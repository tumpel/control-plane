#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { approvesOwnPull } from "./agent-review.mjs";

const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
appendFileSync(process.env.GITHUB_OUTPUT, `approved=${approvesOwnPull(event)}\n`);
