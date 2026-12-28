import supertest from "supertest";
import { createApp } from "src/graphql/app";
import { randomEmail } from "src/util/random";
import { expectMutation } from "@snowtop/ent-graphql-tests";
import { encodeGQLID } from "@snowtop/ent/graphql";
import schema from "src/graphql/generated/schema";
import { graphqlUploadExpress } from "@snowtop/ent/graphql/upload";
import { createEvent } from "src/testutils";
import type { RequestContext } from "@snowtop/ent";
import { once } from "node:events";
import { Readable } from "node:stream";
import { ImportGuestResolver } from "../import_guests";

test("only the configured web origin can preflight uploads", async () => {
  const allowed = "https://rsvp.example.com";
  const app = createApp({ NODE_ENV: "test", RSVP_WEB_ORIGIN: allowed });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    expect(server.address()).toMatchObject({ address: "127.0.0.1" });
    const client = supertest(server);
    for (const origin of [allowed, "https://other.example.com"]) {
      const response = await client
        .options("/graphql")
        .set("Origin", origin)
        .set("Access-Control-Request-Method", "POST")
        .set("Access-Control-Request-Headers", "GraphQL-Require-Preflight")
        .expect(204);
      const headers = response.headers["access-control-allow-headers"].split(",");
      expect(headers.includes("GraphQL-Require-Preflight")).toBe(origin === allowed);
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test("a failed upload rejects the import without saving guest groups", async () => {
  const event = await createEvent();
  const context = { getViewer: () => event.viewer } as RequestContext;
  const error = new Error("upload read failed");
  async function* chunks() {
    yield "invitationName,name,emailAddress\nStark,Arya,arya@example.com\n";
    throw error;
  }
  const file = Promise.resolve({
    filename: "guests.csv",
    mimetype: "text/csv",
    encoding: "7bit",
    createReadStream: () => Readable.from(chunks()),
    stream: () => Readable.toWeb(Readable.from(chunks())),
    completed: Promise.resolve(),
  });

  await expect(
    new ImportGuestResolver().importGuests(context, event.id, file),
  ).rejects.toBe(error);
  expect(await event.queryGuestGroups().queryRawCount()).toBe(0);
});

test("bulk upload. required columns not provided", async () => {
  const event = await createEvent();

  const csv = `invitationName, name
  Ms. Arya Stark, Arya Stark
  Mr. Rickon Stark, Rickon Stark`;

  await expectMutation(
    {
      viewer: event.viewer,
      schema: schema,
      mutation: "importGuests",
      args: {
        eventId: encodeGQLID(event),
        file: Buffer.from(csv),
      },
      disableInputWrapping: true,
      expectedError: /required columns emailAddress not provided/,
      headers: { "GraphQL-Require-Preflight": "true" },
      customHandlers: [graphqlUploadExpress({ schema })],
    },
    ["id", encodeGQLID(event)],
  );
});

interface guest {
  name: string;
  emailAddress?: string;
}

interface guestGroup {
  name: string;
  guests: guest[];
}

// headers are name: /additional guest, emailAddress: null don't include it or yes include it
async function doTest(headers: guest[], gs: guestGroup[]) {
  const event = await createEvent();

  let lines: string[] = [];

  let firstLine = ["invitationName"];
  for (const header of headers) {
    firstLine.push(header.name);
    if (header.emailAddress) {
      firstLine.push(header.emailAddress);
    }
  }
  // header...
  lines.push(firstLine.join(", "));

  const m = new Map<string, guestGroup>();
  let expNames: string[] = [];
  for (const g of gs) {
    let line = [g.name];
    if (g.guests.length < 1) {
      throw new Error("at least one guest required");
    }

    for (let i = 0; i < headers.length; i++) {
      const gg = g.guests[i];
      line.push(gg?.name || "");
      if (headers[i].emailAddress) {
        line.push(gg?.emailAddress || "");
      }
    }
    lines.push(line.join(", "));
    m.set(g.name, g);
    expNames.push(g.name);
  }

  const csv = lines.join("\n");
  //  console.log(csv);

  await expectMutation(
    {
      viewer: event.viewer,
      schema: schema,
      mutation: "importGuests",
      args: {
        eventId: encodeGQLID(event),
        file: Buffer.from(csv),
      },
      disableInputWrapping: true,
      headers: { "GraphQL-Require-Preflight": "true" },
      customHandlers: [graphqlUploadExpress({ schema })],
    },
    ["id", encodeGQLID(event)],
    ["guestGroups.rawCount", gs.length],
  );

  const guestGroups = await event.queryGuestGroups().queryEnts();
  const names = await Promise.all(
    guestGroups.map(async (g) => {
      const name = g.invitationName;
      const gg = m.get(name);
      expect(gg).toBeDefined();

      const guests = await g.queryGuests().queryEnts();
      expect(guests.length).toEqual(gg?.guests.length);

      expect(guests.map((g) => g.name).sort()).toEqual(
        gg?.guests.map((g) => g.name).sort(),
      );

      return name;
    }),
  );
  expect(names.sort()).toStrictEqual(expNames.sort());
}

test("bulk upload guests", async () => {
  await doTest(
    [
      {
        name: "name",
        emailAddress: "emailAddress",
      },
    ],
    [
      {
        name: "Ms. Arya Stark",
        guests: [
          {
            name: "Arya Stark",
            emailAddress: randomEmail(),
          },
        ],
      },
      {
        name: "Mr. Robb Stark",
        guests: [
          {
            name: "Robb Stark",
            emailAddress: randomEmail(),
          },
        ],
      },
      {
        name: "Mr. Rickon Stark",
        guests: [
          {
            name: "Rickon Stark",
            emailAddress: randomEmail(),
          },
        ],
      },
      {
        name: "Mr. Bran Stark",
        guests: [
          {
            name: "Bran Stark",
            emailAddress: randomEmail(),
          },
        ],
      },
      {
        name: "Mr. Rickon Stark",
        guests: [
          {
            name: "Rickon Stark",
            emailAddress: randomEmail(),
          },
        ],
      },
    ],
  );
});

test("bulk upload. extra guest", async () => {
  await doTest(
    [
      {
        name: "name",
        emailAddress: "emailAddress",
      },
      {
        // Talisa Stark is the only extra guest
        name: "additional guest",
      },
    ],
    [
      {
        name: "Ms. Arya Stark",
        guests: [
          {
            name: "Arya Stark",
            emailAddress: randomEmail(),
          },
        ],
      },
      {
        name: "King and Queen of the north",
        guests: [
          {
            name: "Robb Stark",
            emailAddress: randomEmail(),
          },
          {
            name: "Talisa Stark",
          },
        ],
      },
      {
        name: "Mr. Rickon Stark",
        guests: [
          {
            name: "Rickon Stark",
            emailAddress: randomEmail(),
          },
        ],
      },
      {
        name: "Mr. Bran Stark",
        guests: [
          {
            name: "Bran Stark",
            emailAddress: randomEmail(),
          },
        ],
      },
      {
        name: "Mr. Rickon Stark",
        guests: [
          {
            name: "Rickon Stark",
            emailAddress: randomEmail(),
          },
        ],
      },
    ],
  );
});

test("bulk upload. multiple extra guests", async () => {
  await doTest(
    [
      {
        name: "name",
        emailAddress: "emailAddress",
      },
      {
        name: "additional guest",
        emailAddress: "additional guest email",
      },
      {
        name: "additional guest 2",
        emailAddress: "additional guest 2 email",
      },
    ],
    [
      {
        name: "Ms. Arya Stark",
        guests: [
          {
            name: "Arya Stark",
            emailAddress: randomEmail(),
          },
        ],
      },
      {
        name: "King and Queen of the North",
        guests: [
          {
            name: "Robb Stark",
            emailAddress: randomEmail(),
          },
          {
            name: "Talisa Stark",
          },
          {
            name: "future baby Stark",
            emailAddress: randomEmail(),
          },
        ],
      },
      {
        name: "Mr. Edmure Tully",
        guests: [
          {
            name: "Edmure Tully",
            emailAddress: randomEmail(),
          },
          {
            name: "Roslyn Frey",
          },
        ],
      },
    ],
  );
});
