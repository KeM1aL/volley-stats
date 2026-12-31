"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { MatchFormat, TeamMember } from "@/lib/types";
import { PlayerPosition } from "@/lib/enums";
import { COURT_VIEWS } from "@/lib/matches/court-views";
import { existingPositions } from "@/lib/matches/set-lineup";

interface CourtDiagramProps {
  players: TeamMember[];
  playerById: Map<string, TeamMember>;
  lineup: { [key in PlayerPosition]?: string };
  matchFormat: MatchFormat;
  /** Positions drawn with a destructive border (e.g. a player without a role). */
  invalidPositions?: readonly PlayerPosition[];
  className?: string;
  onSelect?: (position: PlayerPosition | null) => void;
}

export function CourtDiagram({
  players,
  playerById,
  lineup,
  matchFormat,
  invalidPositions,
  className,
  onSelect,
}: CourtDiagramProps) {
  const t = useTranslations("matches");
  const [selectedPosition, setSelectedPosition] =
    useState<PlayerPosition | null>(null);
  const [netPosition, setNetPosition] = useState<"right" | "left">("right");
  const view = COURT_VIEWS[matchFormat?.format]?.[netPosition];

  return (
    <div className={cn("relative aspect-3/2 bg-muted rounded-lg min-h-[200px] max-h-[400px]", className)}>
      {/* Court outline */}
      <div className="absolute inset-4 border-2 border-primary">
        {/* 3-meter line */}
        {netPosition === "right" && (
          <div className="absolute top-0 right-1/3 bottom-0 border-r-2 border-dashed border-primary opacity-50" />
        )}
        {netPosition === "left" && (
          <div className="absolute top-0 right-2/3 bottom-0 border-r-2 border-dashed border-primary opacity-50" />
        )}

        {/* Player positions */}
        {view &&
          existingPositions(matchFormat.format).map((pos) => (
            <div
              key={pos}
              className="absolute w-10 h-10 md:w-12 md:h-12 -translate-x-1/2 -translate-y-1/2 cursor-pointer"
              style={{
                left: view[pos]?.x,
                top: view[pos]?.y,
              }}
            >
              <Button
                variant="ghost"
                data-testid={`court-position-${pos}`}
                className={cn(
                  "flex items-center justify-center w-full h-full rounded-full bg-background",
                  selectedPosition === pos ? "border-4" : "border-2",
                  invalidPositions?.includes(pos)
                    ? "border-destructive"
                    : selectedPosition === pos
                      ? "border-indigo-500"
                      : "border-primary"
                )}
                onClick={() => {
                  if (selectedPosition === pos) {
                    setSelectedPosition(null);
                    onSelect?.(null);
                  } else {
                    setSelectedPosition(pos);
                    onSelect?.(pos);
                  }
                }}
              >
                <span className="text-sm font-medium">
                  {lineup[pos]
                    ? `#${playerById.get(lineup[pos]!)?.number}`
                    : pos.toUpperCase()}
                </span>
              </Button>
            </div>
          ))}
      </div>

      {/* Rotation control */}
      <Button
        size="sm"
        variant="outline"
        className="absolute bottom-2 right-6"
        onClick={() =>
          setNetPosition(netPosition === "right" ? "left" : "right")
        }
      >
        <RotateCcw className="h-4 w-4 mr-2" />
        {t("court.rotateCourt")}
      </Button>
    </div>
  );
}
