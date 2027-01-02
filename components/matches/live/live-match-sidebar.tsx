"use client";

import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  ChevronLeft,
  ChevronRight,
  ChartBar,
  CalendarClock,
  CircleStop,
  Grid3x3,
  Target,
} from "lucide-react";

type PanelType = "stats" | "events" | "court" | "points" | null;

interface LiveMatchSidebarProps {
  activePanel: PanelType;
  onPanelChange: (panel: PanelType) => void;
  showPanel: boolean;
  onTogglePanel: () => void;
  navExpanded?: boolean;
  onToggleNav?: () => void;
  /** Closes the open panel and the labels: the caret's action while either is open. */
  onCollapse?: () => void;
  isMobile?: boolean;
  isLandscape?: boolean;
  /** Asks to close a match no team has won yet; absent while scoring is blocked: no button. */
  onCloseMatch?: () => void;
}

export function LiveMatchSidebar({
  activePanel,
  onPanelChange,
  showPanel,
  onTogglePanel,
  navExpanded = false,
  onToggleNav,
  onCollapse,
  isMobile = false,
  isLandscape = false,
  onCloseMatch,
}: LiveMatchSidebarProps) {
  const t = useTranslations("stats.sidebar");
  const closeLabel = useTranslations("matches.live.close")("button");

  const menuItems = [
    {
      id: "stats",
      title: t("stats"),
      icon: ChartBar,
      onClick: () => {
        if (activePanel === "stats") {
          onTogglePanel();
        } else {
          onPanelChange("stats");
          if (!showPanel) {
            onTogglePanel();
          }
        }
      },
      isActive: activePanel === "stats" && showPanel,
    },
    {
      id: "events",
      title: t("events"),
      icon: CalendarClock,
      onClick: () => {
        if (activePanel === "events") {
          onTogglePanel();
        } else {
          onPanelChange("events");
          if (!showPanel) {
            onTogglePanel();
          }
        }
      },
      isActive: activePanel === "events" && showPanel,
    },
    {
      id: "points",
      title: t("points"),
      icon: Target,
      onClick: () => {
        if (activePanel === "points") {
          onTogglePanel();
        } else {
          onPanelChange("points");
          if (!showPanel) {
            onTogglePanel();
          }
        }
      },
      isActive: activePanel === "points" && showPanel,
    },
    {
      id: "court",
      title: t("court"),
      icon: Grid3x3,
      onClick: () => {
        if (activePanel === "court") {
          onTogglePanel();
        } else {
          onPanelChange("court");
          if (!showPanel) {
            onTogglePanel();
          }
        }
      },
      isActive: activePanel === "court" && showPanel,
    },
  ];

  // Landscape mobile: Compact vertical icon bar
  if (isLandscape) {
    return (
      <div className="flex flex-col items-center gap-1 p-1 bg-muted/30 h-full overflow-y-auto">
        {menuItems.map((item) => (
          <Button
            key={item.id}
            data-testid={`sidebar-btn-${item.id}`}
            variant={item.isActive ? "default" : "ghost"}
            size="icon"
            onClick={item.onClick}
            className={cn(
              "h-8 w-8 shrink-0",
              item.isActive && "bg-primary text-primary-foreground"
            )}
          >
            <item.icon className="h-4 w-4" />
            <span className="sr-only">{item.title}</span>
          </Button>
        ))}
        {/* Apart from the panels, at the far end from them and from the point buttons. */}
        {onCloseMatch && (
          <Button
            data-testid="close-match-btn"
            variant="ghost"
            onClick={onCloseMatch}
            title={closeLabel}
            className="mt-auto -mx-1 h-11 w-11 shrink-0 p-0 text-destructive hover:text-destructive"
          >
            <CircleStop className="h-5 w-5" />
            <span className="sr-only">{closeLabel}</span>
          </Button>
        )}
      </div>
    );
  }

  // Mobile: Horizontal icon bar
  if (isMobile) {
    return (
      <div className="flex items-center gap-2 p-2">
        {menuItems.map((item) => (
          <Button
            key={item.id}
            data-testid={`sidebar-btn-${item.id}`}
            variant={item.isActive ? "default" : "ghost"}
            size="icon"
            onClick={item.onClick}
            className={cn(
              "h-10 w-10",
              item.isActive && "bg-primary text-primary-foreground"
            )}
          >
            <item.icon className="h-5 w-5" />
            <span className="sr-only">{item.title}</span>
          </Button>
        ))}
        {onCloseMatch && (
          <Button
            data-testid="close-match-btn"
            variant="outline"
            onClick={onCloseMatch}
            className="ml-auto h-10 gap-1.5 px-2 text-destructive hover:text-destructive"
          >
            <CircleStop className="h-5 w-5" />
            <span className="text-xs">{closeLabel}</span>
          </Button>
        )}
      </div>
    );
  }

  // Desktop/Tablet: Vertical collapsible nav. The caret collapses everything (panel and labels)
  // while either is open, and expands the labels otherwise.
  const expanded = navExpanded || showPanel;
  return (
    <div className="flex flex-col h-full bg-muted/30 border-r transition-all duration-300 ease-in-out overflow-hidden">
      {/* Collapse/Expand Toggle */}
      {onToggleNav && (
        <div className="shrink-0 p-1 border-b">
          <Button
            variant="ghost"
            size="icon"
            data-testid="sidebar-toggle"
            data-state={expanded ? "expanded" : "collapsed"}
            onClick={expanded && onCollapse ? onCollapse : onToggleNav}
            className="w-full h-8"
          >
            {expanded ? (
              <ChevronLeft className="h-4 w-4" />
            ) : (
              <ChevronRight className="h-4 w-4" />
            )}
            <span className="sr-only">
              {expanded ? t("collapse") : t("expand")} {t("navigation")}
            </span>
          </Button>
        </div>
      )}

      {/* Nav Items */}
      <div className="flex-1 py-1 px-1 min-h-0 flex flex-col">
        {menuItems.map((item) => (
          <Button
            key={item.id}
            data-testid={`sidebar-btn-${item.id}`}
            variant={item.isActive ? "secondary" : "ghost"}
            onClick={item.onClick}
            className={cn(
              "w-full justify-start gap-3 h-14 mb-0.5",
              navExpanded ? "px-3" : "px-2",
              item.isActive && "bg-secondary"
            )}
          >
            <item.icon className="h-5 w-5 shrink-0" />
            {navExpanded && <span className="text-sm">{item.title}</span>}
          </Button>
        ))}
      </div>

      {onCloseMatch && (
        <div className="shrink-0 border-t p-1">
          <Button
            data-testid="close-match-btn"
            variant="ghost"
            onClick={onCloseMatch}
            title={closeLabel}
            className={cn(
              "h-14 w-full justify-start gap-3 text-destructive hover:text-destructive",
              navExpanded ? "px-3" : "px-2"
            )}
          >
            <CircleStop className="h-5 w-5 shrink-0" />
            <span className={navExpanded ? "text-sm" : "sr-only"}>{closeLabel}</span>
          </Button>
        </div>
      )}
    </div>
  );
}
