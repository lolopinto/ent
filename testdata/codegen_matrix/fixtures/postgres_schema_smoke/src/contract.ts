import type { IDViewer } from "@snowtop/ent";
import { SearchDocument } from "./ent";
import CreateReminder from "./ent/reminder/actions/create_reminder_action";

// Compiled against the installed declarations by the strict fixture build.
export async function checkReadTypes(viewer: IDViewer, doc: SearchDocument) {
  const action = CreateReminder.create(viewer, { title: "trigger" });
  const preview =
    await action.builder.orchestrator.getPossibleUnsafeEntForPrivacy();
  // @ts-expect-error creation privacy runs before the trigger supplies the date
  preview.scheduled.slice(0, 4);
  // @ts-expect-error internal fields may also be absent
  preview.labels.length;
  preview.scheduled?.slice(0, 4);
  const saved = await action.saveX();
  saved.scheduled.slice(0, 4);
  saved.labels.map((label) => label.trim());
  // @ts-expect-error historical revisions may have no author
  doc.prefs.history?.map((revision) => revision.author.fullName);
  doc.prefs.history?.map((revision) => revision.author?.fullName);
  // @ts-expect-error the list and its elements are independently nullable
  doc.reviewDates?.map((day) => day.slice(0, 4));
  doc.reviewDates?.map((day) => day?.slice(0, 4));
  // @ts-expect-error a nullable enum element also requires a guard
  doc.tags?.map((tag) => tag.toLowerCase());
  doc.tags?.map((tag) => tag?.toLowerCase());
  doc.ranks.map((rank) => rank.toFixed());
}
