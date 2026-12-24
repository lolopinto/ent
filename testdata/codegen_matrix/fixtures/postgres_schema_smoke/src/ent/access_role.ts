import { AllowIfViewerPrivacyPolicy } from "@snowtop/ent";
import { AccessRoleBase } from "./generated/access_role_base";

export class AccessRole extends AccessRoleBase {
  getPrivacyPolicy() {
    return AllowIfViewerPrivacyPolicy;
  }
}
