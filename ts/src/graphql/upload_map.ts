import {
  type FragmentDefinitionNode,
  type GraphQLSchema,
  type GraphQLType,
  Kind,
  getNamedType,
  getNullableType,
  getOperationAST,
  isInputObjectType,
  isListType,
  parse,
  typeFromAST,
  visit,
} from "graphql";

export class UploadError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new UploadError(message);
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export interface GraphQLOperation {
  query: string;
  operationName?: string | null;
  variables: Record<string, unknown>;
}

function isOperation(body: unknown): body is GraphQLOperation {
  return (
    object(body) &&
    typeof body.query === "string" &&
    object(body.variables) &&
    (body.operationName == null || typeof body.operationName === "string")
  );
}

// Only replace existing null placeholders. Never create properties from client paths.
function setFile(
  variables: Record<string, unknown>,
  path: string,
  file: unknown,
  variableType: GraphQLType | undefined,
  schema?: GraphQLSchema,
) {
  const parts = path.split(".");
  const invalid = "Invalid upload variable path";
  check(parts[0] === "variables" && parts.length >= 2, invalid);
  let parent: unknown = variables;
  for (let i = 1; i < parts.length; i++) {
    const key = parts[i];
    if (key === "__proto__" || key === "prototype" || key === "constructor") {
      throw new UploadError(invalid);
    }
    check(
      (Array.isArray(parent)
        ? /^(0|[1-9]\d*)$/.test(key)
        : object(parent) && /^[_A-Za-z][_0-9A-Za-z]*$/.test(key)) &&
        Object.prototype.hasOwnProperty.call(parent, key),
      invalid,
    );
    if (schema && i > 1) {
      if (Array.isArray(parent)) {
        const list = getNullableType(variableType);
        variableType = isListType(list) ? list.ofType : undefined;
      } else {
        // GraphQL coerces a non-array value to a singleton at each list level.
        const input = getNamedType(variableType);
        variableType = isInputObjectType(input)
          ? input.getFields()[key]?.type
          : undefined;
      }
    }
    const container = parent as Record<string, unknown>;
    if (i === parts.length - 1) {
      check(container[key] === null, invalid);
      if (schema) {
        const type = getNamedType(variableType);
        check(type != null && type === schema.getType("Upload"), invalid);
      }
      container[key] = file;
    } else {
      parent = container[key];
    }
  }
}

export function mapUploads(
  body: unknown,
  map: unknown,
  maxFiles: number,
  makeFile: (key: string) => unknown,
  schema?: GraphQLSchema,
): GraphQLOperation {
  check(isOperation(body), "Expected one GraphQL operation with variables");
  check(
    object(map) && Object.keys(map).length,
    "Expected a nonempty upload map",
  );
  if (Object.keys(map).length > maxFiles) {
    throw new UploadError("Too many files", 413);
  }
  const document = parse(body.query, { maxTokens: 10000 });
  const operation = getOperationAST(document, body.operationName);
  check(
    operation && operation.operation !== "subscription",
    "Invalid upload operation",
  );
  const variables = new Map(
    operation.variableDefinitions?.map((def) => [
      def.variable.name.value,
      def.type,
    ]),
  );
  const used = new Set<string>();
  for (const [key, paths] of Object.entries(map)) {
    check(
      key &&
        Array.isArray(paths) &&
        paths.length === 1 &&
        typeof paths[0] === "string",
      "Each file must have one variable path",
    );
    const name = paths[0].split(".")[1];
    const definition = variables.get(name);
    check(definition, "Undeclared upload variable");
    used.add(name);
    setFile(
      body.variables,
      paths[0],
      makeFile(key),
      schema && typeFromAST(schema, definition),
      schema,
    );
  }

  // Count references from the selected operation, including fragment spreads.
  // Two visits suffice to detect reuse, even in a cyclic or branching document.
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(def.name.value, def);
    }
  }
  const seen = new Set<string>();
  const visits = new Map<string, number>();
  const pending: (typeof operation | FragmentDefinitionNode)[] = [operation];
  while (pending.length) {
    visit(pending.pop()!, {
      VariableDefinition: () => false,
      Variable({ name }) {
        if (used.has(name.value)) {
          check(!seen.has(name.value), "Upload variable used more than once");
          seen.add(name.value);
        }
      },
      FragmentSpread({ name }) {
        const fragment = fragments.get(name.value);
        const count = visits.get(name.value) ?? 0;
        if (fragment && count < 2) {
          visits.set(name.value, count + 1);
          pending.push(fragment);
        }
      },
    });
  }
  check(seen.size === used.size, "Unused upload variable");
  // Keep extensions and other operation metadata for downstream middleware.
  return body;
}
