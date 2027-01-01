"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

function dataDir() {
  return process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
}

function statePath(file) {
  return path.join(dataDir(), file);
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(statePath(file), "utf8"));
  } catch (_) {
    return fallback;
  }
}

function saveJson(file, value) {
  const target = statePath(file);
  const tmp = `${target}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, target);
}

module.exports = { dataDir, statePath, loadJson, saveJson };
