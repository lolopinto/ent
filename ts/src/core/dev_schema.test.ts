import fs from "fs";
import os from "os";
import path from "path";
import {
  devSchemaSearchPath,
  isDevSchemaEnabled,
  resolveDevSchema,
} from "./dev_schema";

function writeHead(gitDir: string, head: string) {
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), head, "utf8");
}

function makeRepo(branch: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ent-devschema-"));
  writeHead(path.join(dir, ".git"), `ref: refs/heads/${branch}`);
  return dir;
}

function makeDetachedRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ent-devschema-"));
  writeHead(path.join(dir, ".git"), "0123456789abcdef");
  return dir;
}

function makeWorktreeRepo(branch: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ent-devschema-"));
  writeHead(path.join(dir, ".gitdir"), `ref: refs/heads/${branch}`);
  fs.writeFileSync(path.join(dir, ".git"), "gitdir: .gitdir", "utf8");
  return dir;
}

function writeState(
  repo: string,
  state: {
    schemaName: string;
    branchName?: string;
    includePublic?: boolean;
    ignoreBranches?: string[];
  },
) {
  const stateDir = path.join(repo, "src", "schema", ".ent");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "dev_schema.json"),
    JSON.stringify(state),
    "utf8",
  );
}

describe("dev schema enablement", () => {
  const originalEnv = { ...process.env };
  const originalCwd = process.cwd();

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    process.chdir(originalCwd);
  });

  test("enabled false overrides schemaName", () => {
    const repo = makeRepo("main");
    process.chdir(repo);
    process.env.NODE_ENV = "development";
    delete process.env.ENT_DEV_SCHEMA_ENABLED;

    expect(isDevSchemaEnabled({ enabled: false, schemaName: "explicit" })).toBe(
      false,
    );
  });

  test("ignoreBranches disables on matching branch", () => {
    const repo = makeRepo("main");
    process.chdir(repo);
    process.env.NODE_ENV = "development";
    delete process.env.ENT_DEV_SCHEMA_ENABLED;

    expect(
      isDevSchemaEnabled({ enabled: true, ignoreBranches: ["main"] }),
    ).toBe(false);
  });

  test("env override enables even when ignored", () => {
    const repo = makeRepo("main");
    process.chdir(repo);
    process.env.NODE_ENV = "development";
    process.env.ENT_DEV_SCHEMA_ENABLED = "true";

    expect(
      isDevSchemaEnabled({ enabled: true, ignoreBranches: ["main"] }),
    ).toBe(true);
  });

  test("state ignoreBranches disables when no config provided", () => {
    const repo = makeRepo("main");
    process.chdir(repo);
    process.env.NODE_ENV = "development";
    delete process.env.ENT_DEV_SCHEMA_ENABLED;
    writeState(repo, {
      schemaName: "ent_dev_main_abcd1234",
      branchName: "main",
      ignoreBranches: ["main"],
    });

    expect(isDevSchemaEnabled()).toBe(false);
  });
});

describe("dev schema resolution", () => {
  const originalEnv = { ...process.env };
  const originalCwd = process.cwd();

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    process.chdir(originalCwd);
  });

  test("nested state belongs to the application, Git identifies the branch", () => {
    const repo = makeWorktreeRepo("feature");
    const app = path.join(repo, "backend");
    const subdir = path.join(app, "dist", "jobs");
    fs.mkdirSync(subdir, { recursive: true });
    fs.writeFileSync(path.join(app, "package.json"), "{}");
    writeState(repo, { schemaName: "another_app" });
    process.env.NODE_ENV = "development";
    delete process.env.ENT_DEV_SCHEMA_ENABLED;
    try {
      process.chdir(subdir);
      expect(resolveDevSchema()).toEqual({ enabled: false });
      writeState(app, { schemaName: "feature", branchName: "feature" });
      expect(resolveDevSchema().schemaName).toBe("feature");
      process.chdir(app);
      expect(resolveDevSchema().schemaName).toBe("feature");
      writeState(app, { schemaName: "stale", branchName: "other" });
      expect(() => resolveDevSchema()).toThrow(/current branch is "feature"/);
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("sanitizes explicit schemaName", () => {
    const repo = makeRepo("main");
    process.chdir(repo);
    process.env.NODE_ENV = "development";

    const res = resolveDevSchema({ enabled: true, schemaName: "123Bad" });
    expect(res.schemaName).toBe("schema_123bad");
  });

  test("collapses separators and trims boundary underscores", () => {
    const repo = makeRepo("main");
    process.chdir(repo);
    process.env.NODE_ENV = "development";

    const res = resolveDevSchema({
      enabled: true,
      schemaName: "---Feature___Branch---",
    });
    expect(res.schemaName).toBe("feature_branch");
  });

  test("falls back when explicit schemaName sanitizes to empty", () => {
    const repo = makeRepo("main");
    process.chdir(repo);
    process.env.NODE_ENV = "development";

    const res = resolveDevSchema({ enabled: true, schemaName: "---___---" });
    expect(res.schemaName).toBe("schema");
  });

  test("runtime config derives schema without state", () => {
    const repo = makeRepo("feature/add-dev-schema");
    process.chdir(repo);
    process.env.NODE_ENV = "development";
    delete process.env.ENT_DEV_SCHEMA_ENABLED;

    const res = resolveDevSchema({ enabled: true, includePublic: true });
    expect(res.enabled).toBe(true);
    expect(res.branchName).toBe("feature/add-dev-schema");
    expect(res.includePublic).toBe(true);
    expect(res.schemaName).toMatch(
      /^ent_dev_feature_add_dev_schema_[0-9a-f]{8}$/,
    );
  });

  test("runtime config ignores stale state file and uses runtime settings", () => {
    const repo = makeRepo("main");
    process.chdir(repo);
    process.env.NODE_ENV = "development";
    delete process.env.ENT_DEV_SCHEMA_ENABLED;
    writeState(repo, {
      schemaName: "ent_dev_feature_abcd1234",
      branchName: "feature",
      includePublic: false,
    });

    const res = resolveDevSchema({ enabled: true, includePublic: true });
    expect(res.branchName).toBe("main");
    expect(res.includePublic).toBe(true);
    expect(res.schemaName).toMatch(/^ent_dev_main_[0-9a-f]{8}$/);
  });

  test("throws on branch mismatch when using state file", () => {
    const repo = makeRepo("main");
    process.chdir(repo);
    process.env.NODE_ENV = "development";
    writeState(repo, {
      schemaName: "ent_dev_feature_abcd1234",
      branchName: "feature",
    });

    expect(() => resolveDevSchema()).toThrow(
      /dev branch schema state was generated for branch "feature" but current branch is "main"/,
    );
  });

  test("throws when current branch cannot be determined in state-file mode", () => {
    const repo = makeDetachedRepo();
    process.chdir(repo);
    process.env.NODE_ENV = "development";
    writeState(repo, {
      schemaName: "ent_dev_feature_abcd1234",
      branchName: "feature",
    });

    expect(() => resolveDevSchema()).toThrow(/could not be determined/);
  });

  test("resolves worktree gitdir files", () => {
    const repo = makeWorktreeRepo("feature/worktree");
    process.chdir(repo);
    process.env.NODE_ENV = "development";
    delete process.env.ENT_DEV_SCHEMA_ENABLED;

    const res = resolveDevSchema({ enabled: true });
    expect(res.branchName).toBe("feature/worktree");
    expect(res.schemaName).toMatch(/^ent_dev_feature_worktree_[0-9a-f]{8}$/);
  });
});

test("reserves public for database migrations", () => {
  expect(() =>
    resolveDevSchema({ enabled: true, schemaName: "PUBLIC" }),
  ).toThrow("different from public");
});

describe("application search path", () => {
  test("only explicit public fallback extends the dev search path", () => {
    const dev = { enabled: true, schemaName: "branch" };
    expect(devSchemaSearchPath(dev)).toBe("branch");
    expect(devSchemaSearchPath({ ...dev, includePublic: true })).toBe("branch,public");
    expect(devSchemaSearchPath({ enabled: false })).toBeUndefined();
    expect(() => devSchemaSearchPath({ enabled: true })).toThrow("resolved schema name");
  });
});
