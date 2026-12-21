import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point the global pi-config document at a fresh temporary file for every test
// file, so no test reads or writes the real ~/.pi/agent/pi-config.json.
process.env.PI_CONFIG_GLOBAL_FILE = join(mkdtempSync(join(tmpdir(), "pi-config-global-")), "pi-config.json");
