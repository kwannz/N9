import { makeSecretProviderDefinitionRegistry } from "@n9tools/secret-provider-core/shared/definition";
import * as OnePassword from "@n9tools/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
