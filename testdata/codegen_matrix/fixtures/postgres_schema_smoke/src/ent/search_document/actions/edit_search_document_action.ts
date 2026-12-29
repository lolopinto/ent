import { SearchDocument } from "../../internal";
import { EditSearchDocumentActionBase } from "../../generated/search_document/actions/edit_search_document_action_base";

export type { SearchDocumentEditInput } from "../../generated/search_document/actions/edit_search_document_action_base";

export default class EditSearchDocumentAction extends EditSearchDocumentActionBase {
  requiresTransactionScope() {
    return "serializable" as const;
  }

  async validateBeforeCommit() {
    const reserved = await SearchDocument.loadCustomCount({
      query: "SELECT count(*) AS count FROM matrix_pg_search_documents WHERE id = $1 AND title = $2",
      values: [this.builder.existingEnt.id, "reserved"],
    });
    if (reserved) {
      throw new Error("reserved document title");
    }
  }
}
