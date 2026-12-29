// A process that takes a check slot and holds it until it is killed, for the test that a killed
// holder frees its slot. Says "held" on stdout once it has the slot.
import { takeCheckSlot } from "../src/gate/slots.js";

await takeCheckSlot({ pollMs: 50 });
process.stdout.write("held\n");
setInterval(() => undefined, 60_000);
