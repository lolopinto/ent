---
sidebar_position: 5
---

# File Uploads

Use the Express endpoint for multipart uploads. The resolver gets the file as an argument and can use `Context` for viewer access. `createGraphQLFetchHandler` accepts JSON requests only.

## gqlFileUpload

```ts
const gqlFileUpload: CustomType = {
  type: "GraphQLUpload",
  importPath: "@snowtop/ent/graphql/upload",
  tsType: "FileUpload",
  tsImportPath: "@snowtop/ent/graphql/upload",
};
```

`gqlFileUpload` uses the `@snowtop/ent/graphql/upload` wrapper around the optional [graphql-upload](https://www.npmjs.com/package/graphql-upload) package to support File Uploads. It's also a good example of [CustomType](/docs/custom-graphql/gql-field#customtype) usage.

Here's an example usage:

```ts
import type { FileUpload } from "@snowtop/ent/graphql/upload";

export class ImportGuestResolver {
  @gqlMutation({ 
    class: "ImportGuestResolver",
    async: true,
    type: Event,
    args: [
      gqlContextType(),
      {
        name: "eventID",
        type: GraphQLID,
      },
      {
        name: "file",
        type: gqlFileUpload,
      },
    ],
  })
  async importGuests(
    context: Context,
    eventID: ID,
    file: Promise<FileUpload>,
  ) {
  }
}
```

leads to this schema:

```graphql title="src/graphql/generated/schema.gql"
type Mutation {
  importGuests(eventID: ID!, file: Upload!): Event!
}
```

Note this requires the developer to manually run `npm install graphql-upload@15.0.2` to use uploads.
