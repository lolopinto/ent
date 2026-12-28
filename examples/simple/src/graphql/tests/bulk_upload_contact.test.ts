import { expectMutation } from "@snowtop/ent-graphql-tests";
import { encodeGQLID } from "@snowtop/ent/graphql";
import { graphqlUploadExpress } from "@snowtop/ent/graphql/upload";
import CreateUserAction from "../../ent/user/actions/create_user_action";
import schema from "../generated/schema";
import { randomEmail, randomPhoneNumber } from "../../util/random";
import { ExampleViewer, LoggedOutExampleViewer } from "../../viewer/viewer";
import type { RequestContext } from "@snowtop/ent";
import { Readable } from "node:stream";
import { ImportContactResolver } from "../mutations/import_contact";

function createUser() {
  return CreateUserAction.create(new LoggedOutExampleViewer(), {
    firstName: "Jon",
    lastName: "snow",
    emailAddress: randomEmail(),
    phoneNumber: randomPhoneNumber(),
    password: "pa$$w0rd",
  }).saveX();
}

test("a failed upload rejects the import without saving contacts", async () => {
  const user = await createUser();
  const context = {
    getViewer: () => user.viewer,
  } as RequestContext<ExampleViewer>;
  const error = new Error("upload read failed");
  async function* chunks() {
    yield "firstName,lastName,emailAddress\nArya,Stark,arya@example.com\n";
    throw error;
  }
  const file = Promise.resolve({
    filename: "contacts.csv",
    mimetype: "text/csv",
    encoding: "7bit",
    createReadStream: () => Readable.from(chunks()),
    stream: () => Readable.toWeb(Readable.from(chunks())),
    completed: Promise.resolve(),
  });

  await expect(
    new ImportContactResolver().bulkUploadContact(context, user.id, file),
  ).rejects.toBe(error);
  expect(await user.queryContacts().queryRawCount()).toBe(1); // self contact
});

test("bulk upload skips empty records and parses quoted fields", async () => {
  const user = await createUser();
  const csv = `firstName, lastName, emailAddress
  Arya, Stark, ${randomEmail()}

  ,,
  Robb, Stark, ${randomEmail()}
  Rickon, Stark, ${randomEmail()}
  "Bran, the Broken", Stark, ${randomEmail()}
  Rickon, Stark, ${randomEmail()}`;

  await expectMutation(
    {
      viewer: user.viewer,
      schema: schema,
      mutation: "bulkUploadContact",
      args: {
        userId: encodeGQLID(user),
        file: Buffer.from(csv),
      },
      disableInputWrapping: true,
      customHandlers: [graphqlUploadExpress({ schema })],
    },
    ["id", encodeGQLID(user)],
    ["contacts.rawCount", 6], // 5 contacts + self contact
  );
});
