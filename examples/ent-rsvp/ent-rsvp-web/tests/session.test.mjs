import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildSchema, graphql } from "graphql";
import relay from "relay-runtime";
import authGuest from "../src/__generated__/authGuestMutation.graphql.ts";
import eventPageQuery from "../src/__generated__/eventPageQuery.graphql.ts";
import {
  invitationFailure,
  parseInvitation,
  reconcileViewer,
} from "../src/session.ts";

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

test("only a rejected invitation should send a guest to the organizer", async () => {
  function check(fetch) {
    const environment = new relay.Environment({
      network: relay.Network.create(fetch),
      store: new relay.Store(new relay.RecordSource()),
    });
    return new Promise((resolve, reject) => {
      relay.commitMutation(environment, {
        mutation: authGuest,
        variables: {
          input: { emailAddress: "guest@example.com", code: "invite" },
        },
        onError: (error) => resolve(invitationFailure(error)),
        onCompleted: () => reject(new Error("expected the login to fail")),
      });
    });
  }

  assert.equal(
    await check(async () => {
      throw new TypeError("offline");
    }),
    "retry",
  );
  assert.equal(
    await check(async () => ({
      data: null,
      errors: [{ message: "Service unavailable" }],
    })),
    "retry",
  );
  assert.equal(
    await check(async () => ({
      data: null,
      errors: [
        {
          message: "Invalid invitation",
          extensions: { code: "INVALID_INVITATION" },
        },
      ],
    })),
    "invalid",
  );
});

test("the organizer event query reports an anonymous viewer", async () => {
  const schema = buildSchema(
    readFileSync(
      new URL(
        "../../backend/src/graphql/generated/schema.gql",
        import.meta.url,
      ),
      "utf8",
    ),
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
