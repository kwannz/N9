import { SERVICE_LAUNCHER_CONTEXT_ENV, SERVICE_UNIT_ENV } from "../cloud/serviceProtocol.ts";

// Agents inside a managed N9 service inherit its home and launcher context; CI has neither.
for (const name of ["N9CODE_HOME", SERVICE_UNIT_ENV, SERVICE_LAUNCHER_CONTEXT_ENV]) {
  delete process.env[name];
}
