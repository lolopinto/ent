import { afterAll, beforeAll, beforeEach } from "bun:test";
import { cleanupGraphQLTestAgents } from "@snowtop/ent-graphql-tests";
import { FakeComms } from "@snowtop/ent/testutils/fake_comms";
import { FakeLogger } from "@snowtop/ent/testutils/fake_log";
import { ensureBunTestDB, teardownBunTestDB } from "./db_setup";

beforeAll(async () => {
  await ensureBunTestDB();
});

beforeEach(() => {
  FakeLogger.clear();
  FakeComms.clear();
});

afterAll(cleanupGraphQLTestAgents);

afterAll(async () => {
  await teardownBunTestDB();
});
