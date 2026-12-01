"use server";

import { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";

import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";

export async function deletePayout(
  payoutId: string,
) {
  const session = await auth();

  const user = session?.user?.id ? await prisma.user.findFirst({
    where: { id: session.user.id, active: true, role: { in: ["ADMIN", "TREASURER"] } },
    select: { id: true },
  }) : null;
  if (!user) throw new Error("Only an administrator or treasurer can delete payouts.");
  if (!payoutId.trim()) throw new Error("Payout not found.");

  const payout =
    await prisma.payoutRequest.findUnique({
      where: {
        id: payoutId,
      },
      select: {
        id: true,
      },
    });

  if (!payout) {
    throw new Error(
      "Payout not found.",
    );
  }

  await prisma.payoutRequest.delete({
    where: {
      id: payoutId,
    },
  });

  revalidatePath("/");
  revalidatePath("/competitions");
  revalidatePath("/competitions/mens-payouts");
  revalidatePath(
    "/payouts/history",
  );
  revalidatePath(
    "/payouts/approval",
  );
  revalidatePath(
    "/payouts/top-ups",
  );
  revalidatePath(
    "/payouts/section-payments",
  );
  revalidatePath(
    "/payouts/completed",
  );
}

function readPence(value: FormDataEntryValue | null, label: string) {
  if (typeof value !== "string" || !/^\d{1,8}(\.\d{1,2})?$/.test(value.trim())) {
    throw new Error(`Enter a valid ${label} in pounds and pence.`);
  }
  return Math.round(Number(value) * 100);
}

export async function editApprovedPayout(payoutId: string, version: string, form: FormData) {
  const session = await auth();
  const user = session?.user?.id ? await prisma.user.findFirst({
    where: { id: session.user.id, active: true, role: { in: ["ADMIN", "TREASURER"] } },
    select: { id: true, name: true },
  }) : null;
  if (!user) throw new Error("Only an administrator or treasurer can edit approved payouts.");

  const reason = String(form.get("reason") ?? "").trim();
  const correction = String(form.get("correction") ?? "").trim();
  if (!reason || !correction) throw new Error("Enter a payout description and a reason for the correction.");

  await prisma.$transaction(async (tx) => {
    const payout = await tx.payoutRequest.findUnique({
      where: { id: payoutId },
      include: { section: true, competition: true, topUps: true },
    });
    if (!payout || payout.status !== "APPROVED" || payout.topUps.some((line) => line.completed)) {
      throw new Error("Only approved payouts with no completed payments can be edited.");
    }
    if (payout.updatedAt.toISOString() !== version) {
      throw new Error("This payout has changed. Refresh the page and review it again.");
    }

    const byPlayers = payout.calculationType === "PLAYERS_X_FEE";
    const isCompetition = payout.calculationType === "COMPETITION";
    const players = byPlayers ? Number(form.get("players")) : payout.players;
    if (byPlayers && (!Number.isInteger(players) || players! < 1 || players! > 2147483647)) {
      throw new Error("Enter a valid number of players.");
    }
    const feePerPlayer = byPlayers ? readPence(form.get("amountPerPlayer"), "entry fee") : null;
    const gross = byPlayers ? players! * feePerPlayer! : readPence(form.get("gross"), "gross amount");
    if (gross < 1 || gross > 9999999999) throw new Error("Enter a gross amount between £0.01 and £99,999,999.99.");

    const fee = isCompetition ? readPence(form.get("fee"), "payment fee")
      : Math.round(gross * Number(payout.paymentFeeRate));
    const net = gross - fee - Math.round(Number(payout.additionalFees) * 100);
    const playerLines = payout.topUps.filter((line) => line.recipientType === "PLAYER").map((line) => {
      const name = String(form.get(`name-${line.id}`) ?? "").trim();
      if (!name) throw new Error("Enter a name for every player.");
      const amount = readPence(form.get(`amount-${line.id}`), `amount for ${name}`);
      return { line, name, amount };
    });
    const sectionAmount = net - playerLines.reduce((sum, item) => sum + item.amount, 0);
    if (net <= 0 || sectionAmount < 0) throw new Error("Fees and player payouts must fit within the gross amount.");

    const sectionLines = payout.topUps.filter((line) => line.recipientType === "SECTION_ACCOUNT");
    if (sectionLines.length > 1) throw new Error("This payout has multiple section payment lines and requires reconciliation.");
    const sectionLine = sectionLines[0];
    const before = payout.topUps.map((line) => `${line.recipientName}: £${line.amount.toFixed(2)}`).join(", ");
    const audit = `${new Date().toISOString()} · ${user.name ?? user.id} · ${correction}
Previous payout: ${payout.reason}, gross £${payout.grossAmount.toFixed(2)}, fee £${payout.paymentFeeAmount.toFixed(2)}. ${before}`;
    await tx.payoutRequest.update({
      where: { id: payout.id },
      data: {
        reason, players, grossAmount: gross / 100, paymentFeeAmount: fee / 100, netTopUpAmount: net / 100,
        ...(feePerPlayer !== null ? { amountPerPlayer: feePerPlayer / 100 } : {}),
        approvalNotes: [payout.approvalNotes, audit].filter(Boolean).join("\n\n"),
      },
    });
    if (payout.competition && payout.competition.name !== reason) {
      await tx.competition.update({ where: { id: payout.competition.id }, data: { name: reason } });
    }
    for (const { line, name, amount } of playerLines) {
      if (amount === 0) {
        await tx.payoutTopUp.delete({ where: { id: line.id, completed: false } });
      } else {
        await tx.payoutTopUp.update({
          where: { id: line.id, completed: false },
          data: { recipientName: name, amount: amount / 100 },
        });
      }
    }
    // Replace the pending line so a previously opened batch cannot include the corrected payout.
    if (sectionLine) {
      await tx.payoutTopUp.delete({ where: { id: sectionLine.id, completed: false } });
    }
    if (sectionAmount > 0) {
      await tx.payoutTopUp.create({ data: {
        payoutRequestId: payout.id,
        recipientType: "SECTION_ACCOUNT",
        recipientName: payout.section.name,
        amount: sectionAmount / 100,
        accountReference: isCompetition ? reason : sectionLine?.accountReference,
      } });
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2025", "P2034"].includes(error.code)) {
      throw new Error("This payout changed while you were editing it. Refresh the page and review it again.");
    }
    throw error;
  });

  for (const path of ["/", "/payouts/history", "/payouts/top-ups", "/payouts/section-payments", "/payouts/completed", "/competitions", "/competitions/mens-payouts"]) {
    revalidatePath(path);
  }
}
