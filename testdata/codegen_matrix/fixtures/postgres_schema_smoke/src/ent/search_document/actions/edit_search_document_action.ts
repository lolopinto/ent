import type { ScopeValidationContext } from "@snowtop/ent/action";
import { EditSearchDocumentActionBase } from "../../generated/search_document/actions/edit_search_document_action_base";

export type { SearchDocumentEditInput } from "../../generated/search_document/actions/edit_search_document_action_base";

export default class EditSearchDocumentAction extends EditSearchDocumentActionBase {
  requiresTransactionScope() {
    return "serializable" as const;
  }

  async validateBeforeCommit(ctx: ScopeValidationContext) {
    const { rows } = await ctx.query(
      "SELECT title FROM matrix_pg_search_documents WHERE id = $1",
      [this.builder.existingEnt.id],
    );
    if (rows[0].title === "reserved") {
      throw new Error("reserved document title");
    }
  }
}
