import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildSchema, graphql } from "graphql";
import eventPageQuery from "../src/__generated__/eventPageQuery.graphql.ts";
import { parseInvitation, reconcileViewer } from "../src/session.ts";

test("only a URL with neither credential can reuse the saved guest", () => {
  assert.equal(parseInvitation(undefined, undefined), null);
  assert.deepEqual(parseInvitation("guest@example.com", "invite"), {
    emailAddress: "guest@example.com",
    code: "invite",
  });
  for (const [email, code] of [
    ["other@example.com", undefined],
    [undefined, "invite"],
    ["", "invite"],
    ["other@example.com", ""],
    [["one", "two"], "invite"],
    ["other@example.com", ["one", "two"]],
  ]) {
    assert.equal(parseInvitation(email, code), "incomplete");
  }
});

test("the organizer event query reports an anonymous viewer", async () => {
  const schema = buildSchema(
    readFileSync(new URL("../schema.graphql", import.meta.url), "utf8"),
  );
  const { data, errors } = await graphql({
    schema,
    source: eventPageQuery.params.text,
    variableValues: { slug: "wedding" },
    rootValue: { viewer: { user: null } },
  });
  assert.equal(errors, undefined);
  assert.equal(data.viewer?.user, null);
});

test("an anonymous viewer clears only the session used for the request", (t) => {
  const pathname = "/events/wedding/rsvp";
  const redirects = [];
  let stored;
  globalThis.window = {
    location: { pathname, replace: (url) => redirects.push(url) },
    localStorage: {
      getItem: () => JSON.stringify(stored),
      removeItem: () => {
        stored = null;
      },
    },
  };
  t.after(() => {
    delete globalThis.window;
  });

  const user = { token: "one", viewer: { user: { id: "u" }, guest: null } };
  const guest = { token: "two", viewer: { guest: { id: "g" }, user: null } };
  stored = user;
  reconcileViewer(user, undefined);
  reconcileViewer(user, { guest: null });
  reconcileViewer(user, { user: { id: "u" } });
  assert.equal(stored, user);
  reconcileViewer(user, { user: null });
  assert.equal(stored, null);
  assert.deepEqual(redirects, ["/login"]);

  stored = guest;
  reconcileViewer(user, { user: null });
  assert.equal(stored, guest);
  reconcileViewer(guest, { guest: null });
  assert.equal(stored, null);
  assert.deepEqual(redirects, ["/login", pathname]);
});
