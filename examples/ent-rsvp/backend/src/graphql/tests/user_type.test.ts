import { expectMutation } from "@snowtop/ent-graphql-tests";
import { User } from "#src/ent/index";
import { IDViewer } from "@snowtop/ent";
import schema from "#src/graphql/generated/schema";
import { mustDecodeIDFromGQLID } from "@snowtop/ent/graphql";
import { randomEmail } from "#src/util/random";

test("create user", async () => {
  const email = randomEmail();
  await expectMutation(
    {
      mutation: "userCreate",
      schema,
      args: {
        firstName: "Jon",
        lastName: "Snow",
        emailAddress: email,
        password: "pa$$w0rd",
      },
    },
    ["user.firstName", "Jon"],
    ["user.lastName", "Snow"],
    ["user.emailAddress", email],
    [
      "user.id",
      async function (id: string) {
        const decoded = mustDecodeIDFromGQLID(id);
        const vc = new IDViewer(decoded);
        await User.loadX(vc, decoded);
      },
    ],
  );
});
