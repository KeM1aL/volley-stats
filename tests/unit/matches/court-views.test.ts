import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { CourtDiagram } from "@/components/matches/live/court-diagram";
import { CourtDiagramPanel } from "@/components/matches/live/panels/court-diagram-panel";
import { COURT_VIEWS, type NetPosition } from "@/lib/matches/court-views";
import { existingPositions } from "@/lib/matches/set-lineup";
import type { MatchFormat, Set as MatchSet, Team } from "@/lib/types";
import { aSet } from "../helpers/fixtures";
import { renderHtml } from "../helpers/render";

const FORMATS = ["2x2", "3x3", "4x4", "6x6"];
const VIEWS: NetPosition[] = ["right", "left", "top", "bottom"];

/** The coordinates of the positions in the HTML, in order. */
const drawn = (html: string) => [...html.matchAll(/style="left:(\d+%);top:(\d+%)"/g)].map(([, x, y]) => ({ x, y }));
const inTable = (format: string, view: NetPosition) =>
  existingPositions(format).map((position) => COURT_VIEWS[format]![view][position]);

describe("where the players are drawn on the court", () => {
  it.each(FORMATS.flatMap((format) => VIEWS.map((view) => ({ format, view }))))(
    "is a place of its own for each position in $format with the net on the $view",
    ({ format, view }) => {
      const places = inTable(format, view).map((place) => `${place!.x} ${place!.y}`);
      expect(new Set(places).size).toBe(existingPositions(format).length);
    }
  );

  it("is the same court turned by a quarter in 3x3 and 6x6, whatever the side of the net", () => {
    for (const format of ["3x3", "6x6"]) {
      existingPositions(format).forEach((position, index) => {
        const [x, y] = [COURT_VIEWS[format]!.top[position]!.x, COURT_VIEWS[format]!.top[position]!.y].map(parseFloat);
        const at = (left: number, top: number) => ({ x: `${left}%`, y: `${top}%` });
        expect(inTable(format, "right")[index]).toEqual(at(100 - y, x));
        expect(inTable(format, "left")[index]).toEqual(at(y, 100 - x));
        expect(inTable(format, "bottom")[index]).toEqual(at(100 - x, 100 - y));
      });
    }
  });

  it.each(FORMATS)("comes from the same table on the setup screen and in the match panel in %s", (format) => {
    const matchFormat = { format, rotation: true } as MatchFormat;
    const setup = renderHtml(
      createElement(CourtDiagram, { players: [], playerById: new Map(), lineup: {}, matchFormat })
    );
    const panel = renderHtml(
      createElement(CourtDiagramPanel, {
        players: [],
        currentSet: aSet("match") as unknown as MatchSet,
        matchFormat,
        team: { id: "team", name: "Home" } as Team,
      })
    );
    expect(drawn(setup)).toEqual(inTable(format, "right"));
    expect(drawn(panel)).toEqual(inTable(format, "top"));
  });
});
