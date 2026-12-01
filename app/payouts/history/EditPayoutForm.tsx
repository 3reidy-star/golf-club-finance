"use client";

import { useState, useTransition, type FormEvent } from "react";
import { editApprovedPayout } from "./actions";

type Props = {
  id: string;
  version: string;
  reason: string;
  calculationType: string;
  players: number | null;
  amountPerPlayer: string | null;
  gross: string;
  fee: string;
  playerLines: { id: string; name: string; amount: string }[];
};

const inputClass = "block w-full rounded border border-slate-300 px-2 py-1";

export default function EditPayoutForm({ id, version, reason, calculationType, players, amountPerPlayer, gross, fee, playerLines }: Props) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError(null);
    startTransition(async () => {
      try {
        await editApprovedPayout(id, version, form);
        setOpen(false);
      } catch (error) {
        setError(error instanceof Error ? error.message : "Unable to save the correction.");
      }
    });
  }

  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-semibold text-blue-700">Edit payout</summary>
      <form onSubmit={save} className="mt-3 grid min-w-56 gap-3 text-left text-sm">
        <label>Competition or reason<input name="reason" defaultValue={reason} required className={inputClass} /></label>
        {calculationType === "PLAYERS_X_FEE" ? <>
          <label>Players<input name="players" type="number" min="1" defaultValue={players ?? ""} required className={inputClass} /></label>
          <label>Fee per player (£)<input name="amountPerPlayer" type="number" min="0.01" step="0.01" defaultValue={amountPerPlayer ?? ""} required className={inputClass} /></label>
        </> : (
          <label>Gross amount (£)<input name="gross" type="number" min="0.01" step="0.01" defaultValue={gross} required className={inputClass} /></label>
        )}
        {calculationType === "COMPETITION" && (
          <label>Payment fee (£)<input name="fee" type="number" min="0" step="0.01" defaultValue={fee} required className={inputClass} /></label>
        )}
        {playerLines.length > 0 && (
          <fieldset className="grid gap-2">
            <legend className="font-medium">Player top-ups</legend>
            <p className="text-slate-600">Set an amount to zero to remove that top-up.</p>
            {playerLines.map((line) => (
              <div key={line.id} className="grid grid-cols-2 gap-2">
                <label>Player<input name={`name-${line.id}`} defaultValue={line.name} required className={inputClass} /></label>
                <label>Amount (£)<input name={`amount-${line.id}`} type="number" min="0" step="0.01" defaultValue={line.amount} required className={inputClass} /></label>
              </div>
            ))}
          </fieldset>
        )}
        <p className="text-slate-600">The section receives the balance after fees and player top-ups.</p>
        <label>Reason for correction<textarea name="correction" required className={inputClass} /></label>
        {error && <p role="alert" className="text-red-700">{error}</p>}
        <button disabled={pending} className="rounded bg-slate-900 px-3 py-2 font-semibold text-white disabled:opacity-50">
          {pending ? "Saving…" : "Save correction"}
        </button>
      </form>
    </details>
  );
}
