/**
 * The Settings stored-history panel: what the app keeps on this device, and
 * the control that deletes it.
 *
 * Stored history is derived daily totals (tokens, requests, sessions, model
 * shares) kept for up to 730 days so the Stats screen can render instantly
 * and cover ranges no single provider read spans. It never leaves the
 * device. Deleting it touches nothing live — quotas, readings and provider
 * accounts are unaffected, and history rebuilds from future readings. A
 * failed delete is named rather than dressed up as success.
 */

import * as Effect from "effect/Effect";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useState } from "react";

import { storedStatsEpochAtom } from "~/atoms";
import { PANEL, PanelHeader } from "~/components/dashboard/panel";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import * as Ipc from "~/lib/ipc";

export function StoredHistoryPanel() {
  const epoch = useAtomValue(storedStatsEpochAtom);
  const setEpoch = useAtomSet(storedStatsEpochAtom);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [failed, setFailed] = useState(false);

  const confirmDelete = () => {
    setBusy(true);
    setFailed(false);
    Effect.runPromise(Ipc.clearStoredStats()).then(
      () => {
        setBusy(false);
        setOpen(false);
        setDeleted(true);
        setEpoch(epoch + 1);
      },
      () => {
        setBusy(false);
        setFailed(true);
      },
    );
  };

  return (
    <section
      className={`${PANEL} flex flex-col gap-4`}
      data-testid="stored-history-panel"
    >
      <PanelHeader title="Stored history" />
      <p className="-mt-3 text-sm text-muted-foreground">
        AgentGauge keeps up to 730 days of daily usage totals on this device
        so Stats can show history instantly and cover ranges no single
        provider read spans. Nothing leaves this device. Deleting stored
        history does not affect live readings, quotas, or your provider
        accounts — history rebuilds from future readings.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="outline"
          onClick={() => setOpen(true)}
          data-testid="settings-delete-stored-history"
        >
          Delete stored history
        </Button>
        {deleted ? (
          <p
            className="text-sm text-muted-foreground"
            data-testid="stored-history-deleted"
          >
            Stored history deleted. New readings will rebuild it.
          </p>
        ) : null}
        {failed ? (
          <p
            className="text-sm text-destructive"
            data-testid="stored-history-delete-failed"
          >
            Stored history could not be deleted. Try again.
          </p>
        ) : null}
      </div>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent data-testid="stored-history-delete-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete stored history?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently deletes every stored daily total on this
              device. It cannot be undone. Live readings are not affected.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="stored-history-delete-cancel">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDelete}
              disabled={busy}
              data-testid="settings-delete-stored-confirm"
            >
              {busy ? "Deleting…" : "Delete history"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
