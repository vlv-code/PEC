import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { Client } from "ldapts";
import { AdSyncService } from "../src/adSync.js";
import { getAdCachePath } from "../src/storage.js";
import { getAuditLogs } from "../src/audit.js";

/**
 * Guard-2 (INC-APP401-014 ANAMNESIS / verdict 2): a SUCCESSFUL LDAP search
 * that yields ZERO users while a non-empty list is active is the signature of
 * a wrong group DN / filter — not a real fleet change. The old list must be
 * KEPT (replacing it would flip the AD kill-switch OFF for everyone — the
 * .14 incident class: the kill-switch revoked a fresh record). The DC-error
 * path (throw) is pre-existing fault tolerance and is NOT touched here.
 *
 * The LDAP client is injected via the createLdapClient() factory so the full
 * sync() path runs against deterministic fake search results.
 */

class FakeLdapService extends AdSyncService {
  public fakeEntries: any[] = [];

  constructor() {
    super({
      enabled: true,
      ldapUrl: "ldaps://fake-dc.corp:636",
      bindDn: "CN=svc,DC=corp",
      bindPassword: "test-pass",
      searchBase: "DC=corp",
      requiredGroupDn: "CN=ProxyGroup,DC=corp",
    });
  }

  protected createLdapClient(): Client {
    const entries = this.fakeEntries;
    return {
      bind: async () => undefined,
      search: async () => ({ searchEntries: entries }),
      unbind: async () => undefined,
    } as unknown as Client;
  }
}

test("Guard-2: zero-result success keeps the non-empty list, sets lastSyncWarning, audits, skips cache write", async () => {
  const svc = new FakeLdapService();
  svc.setMockAllowedUsers(["alice"]);

  const res = await svc.sync();

  assert.equal(res.success, true, "guard branch still reports success (list kept, not an error)");
  assert.equal(res.count, 1, "count reflects the KEPT list");
  assert.equal(svc.getAllowedUsersCount(), 1);
  assert.equal(svc.isUserAllowed("alice"), true, "previous list still enforced");
  assert.equal(svc.isUserAllowed("bob"), false);
  assert.equal(svc.getLastSyncInfo().lastSyncWarning, true, "state flag exposed via getLastSyncInfo");
  assert.equal(
    fs.existsSync(getAdCachePath()),
    false,
    "guard must NOT overwrite ad_cache.json with an empty list"
  );

  const entry = getAuditLogs().find((a) => a.endpoint === "adSync" && /zero-result/i.test(a.details || ""));
  assert.ok(entry, "Guard-2 audit entry must exist");
  assert.equal(entry!.status, 200);
});

test("Guard-2: zero-result over an EMPTY previous list behaves as before (replace, cache write, no flag)", async () => {
  const svc = new FakeLdapService(); // nobody allowed yet

  const res = await svc.sync();

  assert.equal(res.success, true);
  assert.equal(res.count, 0);
  assert.equal(svc.getLastSyncInfo().lastSyncWarning, false, "no protected list -> no warning flag");
  assert.ok(svc.getLastSyncInfo().lastSyncAt, "success bookkeeping unchanged for the empty-over-empty case");
  assert.equal(fs.existsSync(getAdCachePath()), true, "cache written as before");
});

test("Guard-2: a later non-empty success REPLACES the kept list and clears the flag", async () => {
  const svc = new FakeLdapService();
  svc.setMockAllowedUsers(["alice"]);

  const first = await svc.sync(); // zero-result -> guard holds alice
  assert.equal(first.count, 1);
  assert.equal(svc.getLastSyncInfo().lastSyncWarning, true);

  svc.fakeEntries = [{ sAMAccountName: "bob", userAccountControl: 0 }];
  const second = await svc.sync(); // non-empty -> replace

  assert.equal(second.success, true);
  assert.equal(second.count, 1);
  assert.equal(svc.isUserAllowed("bob"), true, "non-empty success replaces the kept list");
  assert.equal(svc.isUserAllowed("alice"), false, "the held list is truly replaced, not merged");
  assert.equal(svc.getLastSyncInfo().lastSyncWarning, false, "flag cleared on replacement");
  assert.ok(fs.existsSync(getAdCachePath()), "cache written on the replacing sync");
});

test("Guard-2: disabled AD short-circuits before the guard (unchanged behavior)", async () => {
  const svc = new AdSyncService({ enabled: false });
  svc.setMockAllowedUsers(["alice"]);

  // The cache file may already exist from earlier subtests of this file (shared
  // process); what matters is that a DISABLED sync leaves it untouched.
  const cacheBefore = fs.existsSync(getAdCachePath()) ? fs.readFileSync(getAdCachePath(), "utf-8") : null;

  const res = await svc.sync();

  assert.equal(res.success, true);
  assert.equal(res.count, 1);
  assert.equal(svc.getLastSyncInfo().lastSyncWarning, false);
  const cacheAfter = fs.existsSync(getAdCachePath()) ? fs.readFileSync(getAdCachePath(), "utf-8") : null;
  assert.equal(cacheAfter, cacheBefore, "disabled AD never writes cache");
});