import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DB, IDViewer } from "@snowtop/ent";
import { encodeGQLID } from "@snowtop/ent/graphql";
import jwt from "jsonwebtoken";
import supertest from "supertest";
import { AuthCode } from "#src/ent/index";
import EditEventActivityRsvpStatusAction from "#src/ent/event_activity/actions/edit_event_activity_rsvp_status_action";
import { EventActivityRsvpStatusInput } from "#src/ent/generated/event_activity/actions/edit_event_activity_rsvp_status_action_base";
import { createApp } from "#src/graphql/app";
import { createUser, createAndInvitePlusGuests } from "#src/testutils/index";

const secret = randomBytes(32).toString("hex");
const app = createApp({ NODE_ENV: "production", JWT_SECRET: secret });
const fields = "guest { id } user { id }";
const anonymous = { user: null, guest: null };

async function login(kind: "User" | "Guest", input: object) {
  const result = await supertest(app)
    .post("/graphql")
    .send({
      query: `mutation Login($input: Auth${kind}Input!) {
        login: auth${kind}(input: $input) { token viewer { ${fields} } }
      }`,
      variables: { input },
    })
    .expect(200);
  expect(result.headers["set-cookie"]).toBeUndefined();
  if (result.body.errors) {
    const { message, extensions } = result.body.errors[0];
    throw Object.assign(new Error(message), { extensions });
  }
  return result.body.data.login;
}

async function viewer(token?: string) {
  const request = supertest(app).post("/graphql");
  if (token) {
    request.set("Authorization", `Bearer ${token}`);
  }
  const result = await request
    .send({ query: `{ viewer { ${fields} } }` })
    .expect(200);
  expect(result.body.errors).toBeUndefined();
  return result.body.data.viewer;
}

async function invitation() {
  const [activity, [guest]] = await createAndInvitePlusGuests(0);
  const invite = await AuthCode.loadFromGuestIdX(
    new IDViewer(guest.id),
    guest.id,
  );
  return {
    activity,
    guest,
    input: { emailAddress: invite.emailAddress, code: invite.code },
  };
}

test("production requires a strong signing key", () => {
  const env = { NODE_ENV: "production" };
  expect(() => createApp(env)).toThrow("JWT_SECRET");
  expect(() => createApp({ ...env, JWT_SECRET: "short" })).toThrow(
    "JWT_SECRET",
  );
});

test("guest login and later requests load only the guest", async () => {
  const { guest, input } = await invitation();
  const result = await login("Guest", input);
  const expected = { guest: { id: encodeGQLID(guest) }, user: null };
  expect(result.viewer).toEqual(expected);
  expect(await viewer(result.token)).toEqual(expected);
  expect(await viewer()).toEqual(anonymous);
  await expect(
    login("Guest", { ...input, code: randomBytes(32).toString("base64url") }),
  ).rejects.toMatchObject({
    message: "invalid login credentials",
    extensions: { code: "INVALID_INVITATION" },
  });
});

test("an invitation stops working when the guest email changes", async () => {
  const { guest, input } = await invitation();
  await DB.getInstance()
    .getPool()
    .query("UPDATE guests SET email_address = NULL WHERE id = $1", [guest.id]);
  await expect(login("Guest", input)).rejects.toThrow(
    "invalid login credentials",
  );
});

test("invitations expire exactly 30 days after their UTC creation time", async () => {
  const { guest, input } = await invitation();
  const created = "2026-01-01T12:00:00.000Z";
  await DB.getInstance()
    .getPool()
    .query("UPDATE auth_codes SET created_at = $1 WHERE guest_id = $2", [
      created,
      guest.id,
    ]);
  const expiry = Date.parse("2026-01-31T12:00:00.000Z");
  const clock = jest.spyOn(Date, "now");
  try {
    clock.mockReturnValue(expiry - 1);
    await expect(login("Guest", input)).resolves.toHaveProperty("token");
    clock.mockReturnValue(expiry);
    await expect(login("Guest", input)).rejects.toThrow(
      "invalid login credentials",
    );
    clock.mockReturnValue(expiry + 1);
    await expect(login("Guest", input)).rejects.toThrow(
      "invalid login credentials",
    );
  } finally {
    clock.mockRestore();
  }
});

test("legacy six-digit codes cannot log in", async () => {
  const { guest, input } = await invitation();
  const pool = DB.getInstance().getPool();
  await pool.query(
    "UPDATE auth_codes SET created_at = now(), code = '123456' WHERE guest_id = $1",
    [guest.id],
  );
  await expect(login("Guest", { ...input, code: "123456" })).rejects.toThrow(
    "invalid login credentials",
  );
});

test("renewing an invitation replaces its code and preserves the RSVP", async () => {
  const { guest, activity, input } = await invitation();
  const pool = DB.getInstance().getPool();
  const slug = randomUUID();
  await pool.query("UPDATE events SET slug = $1 WHERE id = $2", [
    slug,
    guest.eventId,
  ]);
  const signedIn = new IDViewer(guest.id);
  await EditEventActivityRsvpStatusAction.saveXFromID(signedIn, activity.id, {
    guestId: guest.id,
    rsvpStatus: EventActivityRsvpStatusInput.Attending,
  });
  await pool.query(
    "UPDATE auth_codes SET created_at = now() - interval '31 days', sent_code = true WHERE guest_id = $1",
    [guest.id],
  );
  // Require both configuration files even when CI exports the database URL.
  const cwd = mkdtempSync(join(tmpdir(), "rsvp-renew-"));
  const env = { ...process.env };
  delete env.DB_CONNECTION_STRING;
  delete env.NODE_ENV;
  let link: URL;
  try {
    writeFileSync(join(cwd, ".env"), "NODE_ENV=test\n");
    writeFileSync(
      join(cwd, "ent.yml"),
      JSON.stringify({ db: { test: DB.getInstance().db.config } }),
    );
    const path = execFileSync(
      process.execPath,
      [resolve("scripts/renew-invite.cjs"), String(guest.id)],
      { cwd, env, encoding: "utf8" },
    );
    link = new URL(path.trim(), "http://localhost");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  expect(link.pathname).toBe(`/events/${slug}/rsvp`);
  const code = link.searchParams.get("code");
  expect(code).not.toBe(input.code);
  await expect(login("Guest", input)).rejects.toThrow(
    "invalid login credentials",
  );
  const result = await login("Guest", {
    emailAddress: link.searchParams.get("email"),
    code,
  });
  expect(result.viewer.guest.id).toBe(encodeGQLID(guest));
  expect((await AuthCode.loadFromGuestIdX(signedIn, guest.id)).sentCode).toBe(
    false,
  );
  expect(await guest.queryGuestToAttendingEvents().queryIDs()).toEqual([
    activity.id,
  ]);
});

test("organizer login and later requests load only the user", async () => {
  const user = await createUser();
  const input = { emailAddress: user.emailAddress, password: "pa$$w0rd" };
  await expect(login("User", { ...input, password: "wrong" })).rejects.toThrow(
    "invalid login credentials",
  );
  const result = await login("User", input);
  const expected = { guest: null, user: { id: encodeGQLID(user) } };
  expect(result.viewer).toEqual(expected);
  expect(await viewer(result.token)).toEqual(expected);
});

test("invalid tokens and missing accounts leave the request anonymous", async () => {
  const user = await createUser();
  const { token } = await login("User", {
    emailAddress: user.emailAddress,
    password: "pa$$w0rd",
  });
  const claims = jwt.verify(token, secret) as jwt.JwtPayload;
  expect(claims).toMatchObject({ kind: "user", sub: user.id });
  for (const invalid of [
    "invalid",
    jwt.sign(claims, randomBytes(32)),
    jwt.sign({ ...claims, exp: 1 }, secret),
    jwt.sign({ ...claims, kind: "unknown" }, secret),
    jwt.sign({ ...claims, kind: "guest" }, secret),
    jwt.sign({ ...claims, sub: "invalid" }, secret),
    jwt.sign({ ...claims, sub: randomUUID() }, secret),
  ]) {
    expect(await viewer(invalid)).toEqual(anonymous);
  }
});
