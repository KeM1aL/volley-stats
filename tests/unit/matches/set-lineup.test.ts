import { describe, expect, it } from "vitest";
import { PlayerPosition, PlayerRole } from "@/lib/enums";
import {
  FIELD_ROLES,
  clearPosition,
  defaultFieldRole,
  emptyLineup,
  emptyPositions,
  existingPositions,
  lineupFromSet,
  placePlayer,
  positionsMissingRole,
  roleAt,
  rotateLineup,
  rotatePositions,
  setLibero,
  setRole,
  setupLineup,
  toPlayerRoles,
} from "@/lib/matches/set-lineup";

const { P1, P2, P3, P4, P5, P6 } = PlayerPosition;
const ALL = [P1, P2, P3, P4, P5, P6];

describe("set lineup", () => {
  it("only offers field roles", () => {
    expect(FIELD_ROLES).not.toContain(PlayerRole.LIBERO);
    expect(FIELD_ROLES).toHaveLength(4);
  });

  describe("defaultFieldRole", () => {
    it("maps a field position to its role", () => {
      expect(defaultFieldRole("setter")).toBe(PlayerRole.SETTER);
    });

    it("gives no role for libero, null or an unknown position", () => {
      expect(defaultFieldRole("libero")).toBeNull();
      expect(defaultFieldRole(null)).toBeNull();
      expect(defaultFieldRole(undefined)).toBeNull();
      expect(defaultFieldRole("unknown")).toBeNull();
    });
  });

  describe("placePlayer", () => {
    it("gives the player their default field role", () => {
      const lineup = placePlayer(emptyLineup, P1, "a", "setter");
      expect(lineup.positions[P1]).toBe("a");
      expect(roleAt(lineup, P1)).toBe(PlayerRole.SETTER);
    });

    it("leaves a player whose position is libero without a role on court", () => {
      const lineup = placePlayer(emptyLineup, P3, "lib", "libero");
      expect(lineup.positions[P3]).toBe("lib");
      expect(roleAt(lineup, P3)).toBeNull();
      expect(positionsMissingRole(lineup, ALL)).toContain(P3);
    });

    it("moves a player placed twice, with exactly one roles entry", () => {
      let lineup = placePlayer(emptyLineup, P1, "a", "setter");
      lineup = placePlayer(lineup, P2, "a", "setter");
      expect(lineup.positions[P1]).toBeUndefined();
      expect(lineup.positions[P2]).toBe("a");
      expect(Object.keys(lineup.roles)).toEqual(["a"]);
    });

    it("drops the previous player's role when replacing them", () => {
      let lineup = placePlayer(emptyLineup, P1, "a", "setter");
      lineup = placePlayer(lineup, P1, "b", "opposite");
      expect(lineup.positions[P1]).toBe("b");
      expect(lineup.roles).not.toHaveProperty("a");
      expect(toPlayerRoles(lineup, ALL)).not.toHaveProperty("a");
      expect(roleAt(lineup, P1)).toBe(PlayerRole.OPPOSITE);
    });

    it("clears the libero when the libero is placed on court", () => {
      const withLibero = setLibero(emptyLineup, "lib");
      expect(withLibero.liberoId).toBe("lib");
      const lineup = placePlayer(withLibero, P1, "lib", "libero");
      expect(lineup.liberoId).toBeNull();
    });

    it("does not mutate its input", () => {
      const before = placePlayer(emptyLineup, P1, "a", "setter");
      const snapshot = JSON.stringify(before);
      placePlayer(before, P2, "b", "opposite");
      expect(JSON.stringify(before)).toBe(snapshot);
      expect(emptyLineup).toEqual({ positions: {}, roles: {}, liberoId: null });
    });
  });

  describe("clearPosition", () => {
    it("empties the position and drops the player's role", () => {
      let lineup = placePlayer(emptyLineup, P1, "a", "setter");
      lineup = clearPosition(lineup, P1);
      expect(lineup.positions[P1]).toBeUndefined();
      expect(lineup.roles).toEqual({});
    });
  });

  describe("setRole", () => {
    it("sets the role of the player at the position", () => {
      let lineup = placePlayer(emptyLineup, P3, "lib", "libero");
      lineup = setRole(lineup, P3, PlayerRole.MIDDLE_HITTER);
      expect(roleAt(lineup, P3)).toBe(PlayerRole.MIDDLE_HITTER);
      expect(positionsMissingRole(lineup, ALL)).not.toContain(P3);
    });

    it("rejects the libero role", () => {
      const lineup = placePlayer(emptyLineup, P1, "a", "setter");
      expect(setRole(lineup, P1, PlayerRole.LIBERO)).toEqual(lineup);
    });

    it("does nothing on an empty position", () => {
      expect(setRole(emptyLineup, P1, PlayerRole.SETTER)).toEqual(emptyLineup);
    });
  });

  describe("setLibero", () => {
    it("returns the lineup unchanged for a player on court", () => {
      const lineup = placePlayer(emptyLineup, P1, "a", "setter");
      expect(setLibero(lineup, "a")).toEqual(lineup);
    });

    it("sets and clears the libero", () => {
      const lineup = setLibero(emptyLineup, "lib");
      expect(lineup.liberoId).toBe("lib");
      expect(setLibero(lineup, null).liberoId).toBeNull();
    });
  });

  describe("positionsMissingRole / emptyPositions", () => {
    it("lists positions in the given order, only among existing ones", () => {
      let lineup = placePlayer(emptyLineup, P2, "a", "libero");
      lineup = placePlayer(lineup, P1, "b", "setter");
      lineup = placePlayer(lineup, P5, "c", "libero");
      expect(positionsMissingRole(lineup, [P1, P2, P3, P4])).toEqual([P2]);
      expect(emptyPositions(lineup, [P1, P2, P3, P4])).toEqual([P3, P4]);
    });
  });

  describe("toPlayerRoles", () => {
    it("ignores positions that don't exist and adds the libero", () => {
      let lineup = emptyLineup;
      lineup = placePlayer(lineup, P1, "a", "setter");
      lineup = placePlayer(lineup, P2, "b", "opposite");
      lineup = placePlayer(lineup, P3, "c", "outside_hitter");
      lineup = placePlayer(lineup, P4, "d", "middle_hitter");
      lineup = placePlayer(lineup, P5, "e", "setter");
      lineup = setLibero(lineup, "lib");
      expect(toPlayerRoles(lineup, existingPositions("4x4"))).toEqual({
        a: PlayerRole.SETTER,
        b: PlayerRole.OPPOSITE,
        c: PlayerRole.OUTSIDE_HITTER,
        d: PlayerRole.MIDDLE_HITTER,
        lib: PlayerRole.LIBERO,
      });
    });

    it("leaves out players without a role", () => {
      const lineup = placePlayer(emptyLineup, P1, "lib", "libero");
      expect(toPlayerRoles(lineup, ALL)).toEqual({});
    });
  });

  describe("existingPositions", () => {
    it("returns the positions of each format", () => {
      expect(existingPositions("2x2")).toEqual([P1, P2]);
      expect(existingPositions("3x3")).toEqual([P1, P2, P3]);
      expect(existingPositions("4x4")).toEqual([P1, P2, P3, P4]);
      expect(existingPositions("6x6")).toEqual(ALL);
    });
  });

  describe("rotatePositions", () => {
    it.each([
      { format: "2x2", before: ["a", "b"], after: ["b", "a"] },
      { format: "3x3", before: ["a", "b", "c"], after: ["b", "c", "a"] },
      { format: "4x4", before: ["a", "b", "c", "d"], after: ["b", "c", "d", "a"] },
      { format: "6x6", before: ["a", "b", "c", "d", "e", "f"], after: ["b", "c", "d", "e", "f", "a"] },
    ])("gives each position the player of the next one in $format", ({ format, before, after }) => {
      const at = (players: string[]) => Object.fromEntries(players.map((player, index) => [ALL[index], player]));
      expect(rotatePositions(at(before), format)).toEqual(at(after));
    });

    it("changes nothing in an unknown format", () => {
      expect(rotatePositions({ p1: "a", p2: "b" }, "5x5")).toEqual({ p1: "a", p2: "b" });
      expect(rotatePositions({ p1: "a", p2: "b" }, undefined)).toEqual({ p1: "a", p2: "b" });
    });
  });

  describe("rotateLineup", () => {
    let lineup = placePlayer(emptyLineup, P1, "a", "setter");
    lineup = placePlayer(lineup, P2, "b", "opposite");
    lineup = placePlayer(lineup, P4, "d", "libero");
    lineup = setLibero(lineup, "lib");

    it("moves the players with their roles and the empty positions, not the libero", () => {
      const rotated = rotateLineup(lineup, "6x6");
      expect(rotated.positions).toEqual({ p1: "b", p3: "d", p6: "a" });
      expect(roleAt(rotated, P1)).toBe(PlayerRole.OPPOSITE);
      expect(roleAt(rotated, P6)).toBe(PlayerRole.SETTER);
      expect(emptyPositions(rotated, ALL)).toEqual([P2, P4, P5]);
      expect(positionsMissingRole(rotated, ALL)).toEqual([P3]);
      expect(rotated.liberoId).toBe("lib");
    });

    it("comes back to the same lineup after a full turn", () => {
      let rotated = lineup;
      for (let turn = 1; turn <= 6; turn++) {
        rotated = rotateLineup(rotated, "6x6");
        if (turn < 6) expect(rotated).not.toEqual(lineup);
      }
      expect(rotated).toEqual(lineup);
    });
  });

  describe("the lineup of the next set", () => {
    const starters = { p1: "a", p2: "b", p3: "c", p4: "d", p5: "e", p6: "f" };
    const previousSet = {
      id: "set-1",
      first_lineup: starters,
      // Two rotations and a substitution later
      current_lineup: { p1: "c", p2: "d", p3: "sub", p4: "f", p5: "a", p6: "b" },
      player_roles: {
        a: PlayerRole.SETTER,
        b: PlayerRole.OUTSIDE_HITTER,
        c: PlayerRole.MIDDLE_HITTER,
        d: PlayerRole.OPPOSITE,
        e: PlayerRole.OUTSIDE_HITTER,
        f: PlayerRole.MIDDLE_HITTER,
        lib: PlayerRole.LIBERO,
      },
    };
    const everyone = new Set(["a", "b", "c", "d", "e", "f", "lib", "sub"]);
    const without = (...ids: string[]) => new Set([...everyone].filter((id) => !ids.includes(id)));

    it("is the one the previous set started with: players, roles and libero", () => {
      const lineup = lineupFromSet(previousSet, everyone, ALL);
      expect(lineup.positions).toEqual(starters);
      expect(lineup.liberoId).toBe("lib");
      expect(toPlayerRoles(lineup, ALL)).toEqual(previousSet.player_roles);
    });

    it("only has the positions of the format", () => {
      const lineup = lineupFromSet(previousSet, everyone, existingPositions("4x4"));
      expect(lineup.positions).toEqual({ p1: "a", p2: "b", p3: "c", p4: "d" });
    });

    it("leaves a player without a role when the previous set had none", () => {
      const lineup = lineupFromSet({ ...previousSet, player_roles: {} }, everyone, ALL);
      expect(lineup.positions).toEqual(starters);
      expect(lineup.liberoId).toBeNull();
      expect(positionsMissingRole(lineup, ALL)).toEqual(ALL);
    });

    it("has an empty position or no libero instead of a player no longer available", () => {
      const lineup = lineupFromSet(previousSet, without("b", "lib"), ALL);
      expect(emptyPositions(lineup, ALL)).toEqual([P2]);
      expect(lineup.liberoId).toBeNull();
      expect(toPlayerRoles(lineup, ALL)).not.toHaveProperty("b");
      expect(lineup.positions[P1]).toBe("a");
    });

    it("is empty before the first set", () => {
      expect(setupLineup(null, null, everyone, ALL)).toEqual(emptyLineup);
    });

    it("is what the scorer changed for this set, and only for this one", () => {
      const lineup = rotateLineup(lineupFromSet(previousSet, everyone, ALL), "6x6");
      const draft = { previousSetId: "set-1", lineup };
      expect(setupLineup(draft, previousSet, everyone, ALL)).toEqual(lineup);
      expect(setupLineup(draft, { ...previousSet, id: "set-2" }, everyone, ALL).positions).toEqual(starters);
      expect(setupLineup({ previousSetId: null, lineup }, previousSet, everyone, ALL).positions).toEqual(starters);
      expect(setupLineup({ previousSetId: null, lineup }, null, everyone, ALL)).toEqual(lineup);
    });

    it("drops a player no longer available from what the scorer changed", () => {
      const lineup = rotateLineup(lineupFromSet(previousSet, everyone, ALL), "6x6");
      const shown = setupLineup({ previousSetId: "set-1", lineup }, previousSet, without("a"), ALL);
      expect(shown.positions).toEqual({ p1: "b", p2: "c", p3: "d", p4: "e", p5: "f" });
    });
  });
});
