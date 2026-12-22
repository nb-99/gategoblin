import { afterAll } from "bun:test";
import { cleanupInstalledTemplates } from "./install.ts";

afterAll(cleanupInstalledTemplates);
