import { resolveBattyDir } from "./config";
import { assertLegacyCodemodeSettled } from "./legacy-codemode-readiness";

await assertLegacyCodemodeSettled(resolveBattyDir());
