import { describe, expect, test } from "bun:test";
import { cloudScope } from "../../operations/cloud-backups";

describe("Cloud backup scope", () => {
  const row = { id: "database:/data/example.sqlite", path: "/data/example.sqlite", engine: "SQLite", category: "application" };
  test("shares exclusions and supported-engine boundaries with local backups", () => {
    const inventory = { databases: [row, { ...row, id: "excluded", backupExcluded: true },
      { ...row, id: "host", category: "host runtime" }, { ...row, id: "retained", backupOnly: true },
      { ...row, id: "duck", engine: "DuckDB" }] };
    expect(cloudScope(inventory).databases).toEqual([row]);
  });
  test("manual selections cannot upload unrelated databases", () => {
    const second = { ...row, id: "database:/data/other.sqlite" };
    expect(cloudScope({ databases: [row, second] }, row.id).databases).toEqual([row]);
  });
  test("retry can include unchanged verified backups and supported owner sources", () => {
    const native = { id: "database:/root/.hermes/profiles/runa/state.db", path: "/root/.hermes/profiles/runa/state.db",
      engine: "SQLite", category: "agent runtime", nativeBackupOwner: "Runa" };
    expect(cloudScope({ databases: [native, row] }).databases).toEqual([native, row]);
  });
});
