import { NoteChunk } from "../ent/note_chunk.js";
import { DB, IDViewer } from "@snowtop/ent";
import type { NoteChunkCreateInput } from "../ent/note_chunk/actions/create_note_chunk_action.js";
import CreateNoteAction from "../ent/note/actions/create_note_action.js";
import NoteAddSavedByAction from "../ent/note/actions/note_add_saved_by_action.js";
import CreateNoteChunkAction from "../ent/note_chunk/actions/create_note_chunk_action.js";
import CreateUserAction from "../ent/user/actions/create_user_action.js";
import CreateWorkspaceAction from "../ent/workspace/actions/create_workspace_action.js";
import WorkspaceAddMemberAction from "../ent/workspace/actions/workspace_add_member_action.js";
import { semanticChunkSearch } from "./semantic_search.js";

const dbTest = process.env.POSTGRES_TEST_DB ? test : test.skip;
const bootstrapViewer = new IDViewer("semantic-notes-bootstrap");

function uniqueSuffix() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

describe("semantic notes search integration", () => {
  dbTest("creates semantic notes data and returns workspace-scoped nearest chunks", async () => {
    if (process.env.POSTGRES_TEST_SCHEMA) {
      const { rows } = await DB.getInstance().getPool().query("SHOW search_path");
      const expected = [process.env.POSTGRES_TEST_SCHEMA];
      if (process.env.POSTGRES_TEST_INCLUDE_PUBLIC === "true") {
        expected.push("public");
      }
      expect(rows[0].search_path).toBe(expected.join(","));
    }
    // Verify the selected test database before issuing any writes.
    const { config } = DB.getInstance().db;
    expect(config.host).toBe("localhost");
    expect(config.port).toBe(Number(process.env.POSTGRES_PORT || 54330));
    expect(config.database).toBe(process.env.POSTGRES_TEST_DB);
    const target = await DB.getInstance().getPool().query(
      "SELECT current_database() AS name",
    );
    expect(target.rows[0].name).toBe(process.env.POSTGRES_TEST_DB);
    expect(DB.getInstance().db.postgresDriver).toBe(
      process.env.ENT_POSTGRES_DRIVER ?? "pg",
    );
    const suffix = uniqueSuffix();
    const queryEmbedding = [1, 0, 0, 0, 0, 0];

    const author = await CreateUserAction.create(bootstrapViewer, {
      name: `Author ${suffix}`,
      emailAddress: `author+${suffix}@example.com`,
    }).saveX();
    const member = await CreateUserAction.create(bootstrapViewer, {
      name: `Member ${suffix}`,
      emailAddress: `member+${suffix}@example.com`,
    }).saveX();

    const authorViewer = new IDViewer(author.id);

    const workspace = await CreateWorkspaceAction.create(authorViewer, {
      name: `Workspace ${suffix}`,
      slug: `workspace-${suffix}`,
      creatorId: author.id,
    }).saveX();
    await WorkspaceAddMemberAction.create(authorViewer, workspace)
      .addMember(member)
      .builder.saveX();

    const note = await CreateNoteAction.create(authorViewer, {
      workspaceId: workspace.id,
      authorId: author.id,
      title: `Semantic note ${suffix}`,
      body: "Chunk embeddings should be searchable inside one workspace",
      summary: "Vector search example",
    }).saveX();
    await NoteAddSavedByAction.create(authorViewer, note)
      .addSavedBy(member)
      .builder.saveX();

    const exactChunkInput: NoteChunkCreateInput = {
      noteId: note.id,
      workspaceId: workspace.id,
      ordinal: 0,
      content: `Exact match ${suffix}`,
      embedding: queryEmbedding as never,
    };
    const exactChunk = await CreateNoteChunkAction.create(
      authorViewer,
      exactChunkInput,
    ).saveX();
    const nearbyChunk = await CreateNoteChunkAction.create(authorViewer, {
      noteId: note.id,
      workspaceId: workspace.id,
      ordinal: 1,
      content: `Nearby match ${suffix}`,
      embedding: [0.96, 0.04, 0, 0, 0, 0] as never,
    }).saveX();

    const otherWorkspace = await CreateWorkspaceAction.create(authorViewer, {
      name: `Workspace filtered ${suffix}`,
      slug: `workspace-filtered-${suffix}`,
      creatorId: author.id,
    }).saveX();
    const otherNote = await CreateNoteAction.create(authorViewer, {
      workspaceId: otherWorkspace.id,
      authorId: author.id,
      title: `Filtered note ${suffix}`,
      body: "Should not appear in the search results",
    }).saveX();
    await CreateNoteChunkAction.create(authorViewer, {
      noteId: otherNote.id,
      workspaceId: otherWorkspace.id,
      ordinal: 0,
      content: `Filtered chunk ${suffix}`,
      embedding: queryEmbedding as never,
    }).saveX();

    // The generated policy allows a viewer with the entity's own ID.
    const reloaded = await NoteChunk.loadX(
      new IDViewer(exactChunk.id),
      exactChunk.id,
    );
    expect(exactChunk.embedding).toEqual(queryEmbedding);
    expect(reloaded.embedding).toEqual(queryEmbedding);

    const rows = await semanticChunkSearch({
      workspaceID: String(workspace.id),
      embedding: queryEmbedding,
      limit: 5,
      maxDistance: 0.05,
    });

    expect(rows.map((row) => row.id)).toEqual([exactChunk.id, nearbyChunk.id]);
    expect(rows.every((row) => row.workspace_id === String(workspace.id))).toBe(
      true,
    );
    expect(rows[0].distance).toBeCloseTo(0, 6);
    expect(rows[0].similarity).toBeCloseTo(1, 6);
    expect(rows[1].distance).toBeGreaterThan(rows[0].distance);

    const members = await workspace.queryMembers().queryIDs();
    expect(members).toEqual([member.id]);

    const savedBy = await note.querySavedBy().queryIDs();
    expect(savedBy).toEqual([member.id]);
  });
});
