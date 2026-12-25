// Added for crew-connect. See NOTICE.md.
import type { RuntimeDatabase } from "./runtime-database.ts";

import { describe, expect, it } from "vitest";
import { parseOwnerId } from "../../owner.ts";

/** For the backends that can be reset. */
export function privateLinkResetTests(
  getDatabase: () => RuntimeDatabase & { resetRuntimeData(): void | Promise<void> },
): void {
  it("keeps spent links through a data reset", async () => {
    const id = crypto.randomUUID();
    expect(await getDatabase().spentLinkStore.spend(id, later(15))).toBe(true);

    await getDatabase().resetRuntimeData();

    expect(await getDatabase().spentLinkStore.isSpent(id)).toBe(true);
    expect(await getDatabase().spentLinkStore.spend(id, later(15))).toBe(false);
  });
}

const later = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString();

/** The people map and the spent-link records behave the same on every persistent backend. */
export function privateLinkStoreTests(getDatabase: () => RuntimeDatabase): void {
  describe("people and spent links", () => {
    it("finds a person's owner without creating the person", async () => {
      const { slackPersonStore: people } = getDatabase();
      expect(await people.findOwner("T0009", "U0009")).toBeUndefined();
      expect(await people.findOwner("T0009", "U0009")).toBeUndefined();
      const owner = await people.ownerFor("T0009", "U0009");
      expect(await people.findOwner("T0009", "U0009")).toBe(owner);
    });

    it("gives one permanent owner id to one Slack person, also on two simultaneous first uses", async () => {
      const { slackPersonStore: people } = getDatabase();
      const owners = await Promise.all(Array.from({ length: 6 }, () => people.ownerFor("T0001", "U0001")));
      expect(new Set(owners).size).toBe(1);
      expect(parseOwnerId(owners[0])).toBe(owners[0]);
      expect(await people.ownerFor("T0001", "U0001")).toBe(owners[0]);
    });

    it("never shares an owner between different workspace and user pairs", async () => {
      const { slackPersonStore: people } = getDatabase();
      const owners = await Promise.all([
        people.ownerFor("T0001", "U0001"),
        people.ownerFor("T0001", "U0002"),
        people.ownerFor("T0002", "U0001"),
        // The same characters split differently: a joined key would give these two one row.
        people.ownerFor("T00", "01U0001"),
        people.ownerFor("T0001U", "0001"),
      ]);
      expect(new Set(owners).size).toBe(owners.length);
    });

    it("lets one of many simultaneous spends win, and refuses the link for ever after", async () => {
      const { spentLinkStore: links } = getDatabase();
      const id = crypto.randomUUID();
      expect(await links.isSpent(id)).toBe(false);
      const spends = await Promise.all(Array.from({ length: 6 }, () => links.spend(id, later(15))));
      expect(spends.filter(Boolean)).toHaveLength(1);
      expect(await links.isSpent(id)).toBe(true);
      expect(await links.spend(id, later(15))).toBe(false);
    });

    it("cleans up records only long after their link has expired", async () => {
      const { spentLinkStore: links } = getDatabase();
      const [stale, recent] = [crypto.randomUUID(), crypto.randomUUID()];
      expect(await links.spend(stale, later(-25 * 60))).toBe(true);
      // Just expired: a server whose clock runs behind could still accept the link, so the record stays.
      expect(await links.spend(recent, later(-1))).toBe(true);
      expect(await links.spend(crypto.randomUUID(), later(15))).toBe(true);
      expect(await links.isSpent(stale)).toBe(false);
      expect(await links.isSpent(recent)).toBe(true);
    });
  });
}
