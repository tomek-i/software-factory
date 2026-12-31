import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ChevronDown, ChevronRight, Clock, ExternalLink, RefreshCw } from "lucide-react";
import { StateBadge } from "../components/StateBadge";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Select } from "../components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table";
import { api, type BacklogIssue, type ProjectInfo } from "../lib/api";
import { backlogRows, type BacklogRow } from "../lib/backlog-tree";
import { useProject } from "../lib/project";
import { startLimitText } from "../lib/start-limit";
import { ago, cn, labelStyle } from "../lib/utils";
import { githubUrl } from "./RunDetail";

function QueueButton({ project, issue }: { project: string; issue: BacklogIssue }) {
  const queryClient = useQueryClient();
  const toggle = useMutation({
    mutationFn: () => api.queue(project, issue.number, !issue.queued),
    onSettled: () => queryClient.invalidateQueries(),
  });
  const nothingLeft = !issue.queued && issue.subIssues !== undefined && issue.subIssues.closed === issue.subIssues.total;
  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        size="sm"
        variant={issue.queued ? "outline" : "secondary"}
        disabled={toggle.isPending || nothingLeft}
        title={nothingLeft ? "All its sub-issues are closed" : undefined}
        onClick={() => toggle.mutate()}
      >
        {issue.queued ? "Unqueue" : issue.subIssues ? "Queue all" : "Queue"}
      </Button>
      {toggle.error && (
        <span className="text-xs text-destructive" role="alert">
          {toggle.error.message}
        </span>
      )}
    </div>
  );
}

const PRIORITIES = [0, 1, 2, 3];

/** Sets the issue's priority by hand; the first choice goes by its labels. */
function PrioritySelect({ project, issue }: { project: string; issue: BacklogIssue }) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (priority: number | null) => api.setPriority(project, issue.number, priority),
    onSettled: () => queryClient.invalidateQueries(),
  });
  return (
    <div className="flex flex-col items-start gap-1">
      <Select
        aria-label={`Priority of #${issue.number}`}
        className="h-8 text-xs"
        disabled={save.isPending}
        value={issue.priorityByHand ? String(issue.priority) : ""}
        onChange={(e) => save.mutate(e.target.value === "" ? null : Number(e.target.value))}
      >
        <option value="">{issue.labelPriority === null ? "no priority" : `p${issue.labelPriority} (label)`}</option>
        {PRIORITIES.map((p) => (
          <option key={p} value={p}>
            p{p}
          </option>
        ))}
      </Select>
      {save.error && (
        <span className="text-xs text-destructive" role="alert">
          {save.error.message}
        </span>
      )}
    </div>
  );
}

/** The distinct labels across the issues, sorted alphabetically regardless of case. */
export function distinctLabels(issues: BacklogIssue[]): string[] {
  return [...new Set(issues.flatMap((issue) => issue.labels.map((l) => l.name)))].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

const closedKey = (project: string) => `factory.backlog.closed.${project}`;

// Remembered per browser as a convenience; storage can be missing, blocked or hold anything.
function loadClosed(project: string): Set<number> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(closedKey(project)) ?? "[]");
    return new Set(Array.isArray(saved) ? saved.filter((n) => typeof n === "number") : []);
  } catch {
    return new Set();
  }
}

function saveClosed(project: string, closed: Set<number>): void {
  try {
    localStorage.setItem(closedKey(project), JSON.stringify([...closed]));
  } catch {
    // Not remembered; the choice still holds for this page.
  }
}

/** The arrow that shows or hides an epic's sub-issues. */
function EpicToggle({ number, toggle, onToggle }: { number: number; toggle: NonNullable<BacklogRow["toggle"]>; onToggle: () => void }) {
  const Arrow = toggle.open ? ChevronDown : ChevronRight;
  return (
    <button
      type="button"
      aria-expanded={toggle.open}
      aria-label={`Sub-issues of #${number}`}
      title={toggle.forced ? "Open while the label filter matches a sub-issue" : toggle.open ? "Hide sub-issues" : "Show sub-issues"}
      disabled={toggle.forced}
      onClick={onToggle}
      className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
    >
      <Arrow aria-hidden className="size-4" />
    </button>
  );
}

/** The backlog table, each epic followed by its sub-issues, showing only what `label` matches when one is set. */
export function BacklogTable({ project, issues, label }: { project: string; issues: BacklogIssue[]; label: string }) {
  const [closed, setClosed] = useState(() => loadClosed(project));
  const toggleEpic = (number: number) => {
    const next = new Set(closed);
    if (!next.delete(number)) next.add(number);
    setClosed(next);
    saveClosed(project, next);
  };
  const shown = backlogRows(issues, label, closed);
  // Without an epic to open there is no arrow to line the other titles up with.
  const arrows = shown.some((row) => row.toggle);
  if (shown.length === 0) return <p className="text-sm text-muted-foreground">No open issues with label {label}.</p>;
  return (
    <Card>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Issue</TableHead>
            <TableHead>Author</TableHead>
            <TableHead>Labels</TableHead>
            <TableHead>Latest run</TableHead>
            <TableHead>Priority</TableHead>
            <TableHead className="text-right">Queue</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.map(({ issue, depth, toggle }) => (
            <TableRow key={issue.number}>
              <TableCell className="max-w-lg xl:max-w-xl 2xl:max-w-3xl">
                <div className="flex items-center gap-1.5" style={depth > 0 ? { paddingLeft: `${depth * 2}rem` } : undefined}>
                  {toggle ? <EpicToggle number={issue.number} toggle={toggle} onToggle={() => toggleEpic(issue.number)} /> : arrows && <span aria-hidden className="size-6 shrink-0" />}
                  {depth > 0 && <span className="sr-only">Sub-issue of #{issue.parent}</span>}
                  {/* Only a GitHub link: an issue `factory import` added has no url until it is synced. */}
                  <a href={githubUrl(issue.url)} target="_blank" rel="noreferrer" className="font-mono text-muted-foreground hover:underline">
                    #{issue.number}
                  </a>
                  <span className={cn("truncate", issue.subIssues && "font-semibold")}>{issue.title}</span>
                  <ExternalLink aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                  {issue.subIssues && <Badge className="shrink-0 border">epic</Badge>}
                </div>
              </TableCell>
              <TableCell className="whitespace-nowrap">
                @{issue.author}
                {!issue.trusted && (
                  <Badge className="ml-1.5 bg-amber-500/15 text-amber-700 dark:text-amber-300" title="Not in trust.authors: triage waits for your approval">
                    untrusted
                  </Badge>
                )}
              </TableCell>
              <TableCell>
                {issue.labels.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {issue.labels.map(({ name, color }) => {
                      const style = labelStyle(color);
                      return (
                        <Badge key={name} className={cn("border", !style && "bg-muted text-muted-foreground")} style={style}>
                          {name}
                        </Badge>
                      );
                    })}
                  </div>
                ) : (
                  <span className="text-xs text-muted-foreground">none</span>
                )}
              </TableCell>
              <TableCell>{issue.run ? <StateBadge state={issue.run.state} /> : <span className="text-xs text-muted-foreground">none</span>}</TableCell>
              <TableCell>
                <PrioritySelect project={project} issue={issue} />
              </TableCell>
              <TableCell>
                <div className="flex items-center justify-end gap-2">
                  {issue.waitingOn && <Badge className="bg-amber-500/15 text-amber-700 dark:text-amber-300">{issue.waitingOn}</Badge>}
                  {issue.epic && <Badge className="bg-muted text-muted-foreground">{issue.epic}</Badge>}
                  {issue.position !== null && (
                    <span className="font-mono text-xs text-muted-foreground" title="Place in the queue">
                      Q{issue.position}
                    </span>
                  )}
                  {issue.subIssues && (
                    <span className="font-mono text-xs text-muted-foreground" title={`${issue.subIssues.closed} of ${issue.subIssues.total} sub-issues closed`}>
                      <span aria-hidden>
                        {issue.subIssues.closed}/{issue.subIssues.total}
                      </span>
                      <span className="sr-only">{`${issue.subIssues.closed} of ${issue.subIssues.total} sub-issues closed`}</span>
                    </span>
                  )}
                  <QueueButton project={project} issue={issue} />
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}

function ProjectBacklog({ project }: { project: ProjectInfo }) {
  const queryClient = useQueryClient();
  const backlog = useQuery({ queryKey: ["backlog", project.key], queryFn: () => api.backlog(project.key) });
  const sync = useMutation({ mutationFn: () => api.sync(project.key), onSuccess: () => queryClient.invalidateQueries() });
  const [selected, setSelected] = useState("");
  const labels = distinctLabels(backlog.data?.issues ?? []);
  // A label that no open issue carries any more (after a sync) falls back to all labels.
  const label = labels.includes(selected) ? selected : "";

  return (
    <section className="space-y-3" aria-label={project.name}>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold">{project.name}</h2>
        {backlog.data?.github && <span className="font-mono text-xs text-muted-foreground">{backlog.data.github}</span>}
        <span className="ml-auto text-xs text-muted-foreground">
          {sync.data
            ? `Synced: ${sync.data.open} open, ${sync.data.closed} closed since last sync, ${sync.data.queued} queued.`
            : backlog.data?.syncedAt
              ? `Synced ${ago(backlog.data.syncedAt)}`
              : "Never synced"}
        </span>
        {labels.length > 0 && (
          <Select aria-label="Filter by label" className="h-8 text-xs" value={label} onChange={(e) => setSelected(e.target.value)}>
            <option value="">All labels</option>
            {labels.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </Select>
        )}
        <Button size="sm" variant="outline" disabled={sync.isPending} onClick={() => sync.mutate()}>
          <RefreshCw aria-hidden className={sync.isPending ? "animate-spin" : undefined} /> Sync now
        </Button>
      </div>
      {sync.error && (
        <p className="text-sm text-destructive" role="alert">
          {sync.error.message}
        </p>
      )}
      {backlog.error && <p className="text-sm text-destructive">{backlog.error.message}</p>}
      {backlog.data?.startLimit && (
        <p role="status" className="flex items-start gap-1.5 text-sm text-amber-700 dark:text-amber-400">
          <Clock aria-hidden className="mt-0.5 size-4 shrink-0" />
          {startLimitText(backlog.data.startLimit)}
        </p>
      )}
      {backlog.data?.issues.length === 0 && <p className="text-sm text-muted-foreground">No open issues synced. Sync to pull them from GitHub.</p>}
      {backlog.data && backlog.data.issues.length > 0 && <BacklogTable project={project.key} issues={backlog.data.issues} label={label} />}
    </section>
  );
}

export function Backlog() {
  const { project } = useProject();
  const projects = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const shown = projects.data?.filter((p) => (project ? p.key === project : true)) ?? [];

  return (
    <div className="space-y-8">
      <h1 className="text-xl font-semibold">Backlog</h1>
      {projects.error && <p className="text-sm text-destructive">{projects.error.message}</p>}
      {shown.map((p) =>
        p.status === "ok" ? (
          <ProjectBacklog key={p.key} project={p} />
        ) : (
          <section key={p.key} className="space-y-1">
            <h2 className="text-lg font-semibold">{p.name}</h2>
            <p className="text-sm text-destructive">{p.problem ?? `Can't open it: ${p.status.replace("_", " ")}.`}</p>
          </section>
        ),
      )}
    </div>
  );
}
