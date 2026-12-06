"use server";

import { PayoutStatus, Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";

import { invoiceUser } from "@/lib/invoice-auth";
import { prisma } from "@/lib/prisma";

export async function markPlayerTopUpComplete(
  topUpId: string,
  expectedVersion: string,
) {
  const kevin = await prisma.user.findUnique({
    where: {
      email: "kevin@example.com",
    },
  });

  if (!kevin) {
    throw new Error("Kevin user not found.");
  }

  await prisma.$transaction(async (tx) => {
    const topUp = await tx.payoutTopUp.findUnique({
      where: {
        id: topUpId,
      },

      include: {
        payoutRequest: true,
      },
    });

    if (!topUp) {
      throw new Error("Top-up not found.");
    }

    if (topUp.recipientType !== "PLAYER") {
      throw new Error(
        "Kevin can only complete player top-ups.",
      );
    }

    if (
      topUp.payoutRequest.status !==
      PayoutStatus.APPROVED
    ) {
      throw new Error(
        "This payout is not awaiting top-up.",
      );
    }

    if (topUp.updatedAt.toISOString() !== expectedVersion) {
      throw new Error("This top-up has changed. Refresh the page and check the details before continuing.");
    }

    if (topUp.completed) {
      throw new Error(
        "This player top-up has already been completed.",
      );
    }

    await tx.payoutTopUp.update({
      where: {
        id: topUp.id,
      },

      data: {
        completed: true,
        completedAt: new Date(),
      },
    });

    const outstanding =
      await tx.payoutTopUp.count({
        where: {
          payoutRequestId:
            topUp.payoutRequestId,

          completed: false,
        },
      });

    if (outstanding === 0) {
      await tx.payoutRequest.update({
        where: {
          id: topUp.payoutRequestId,
        },

        data: {
          status: PayoutStatus.PAID,
          paidById: kevin.id,
          paidAt: new Date(),
        },
      });
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  revalidatePath("/payouts/top-ups");
  revalidatePath("/payouts/section-payments");
  revalidatePath("/payouts/history");
  revalidatePath("/");
}

export async function swapOutstandingPlayerPrizes(payoutId: string, firstId: string, secondId: string, expectedVersions: Record<string, string>, reason: string, firstPrize: string, secondPrize: string) {
  const treasurer = await invoiceUser();
  if (!treasurer) throw new Error("Treasurer access required.");
  if (!firstId || !secondId || firstId === secondId || !reason.trim()) throw new Error("Select two different players and enter a correction reason.");
  await prisma.$transaction(async (tx) => {
    const payout = await tx.payoutRequest.findUnique({ where: { id: payoutId }, include: { topUps: true } });
    if (!payout || payout.status !== PayoutStatus.APPROVED || payout.calculationType !== "COMPETITION") throw new Error("Only approved competition payouts can be corrected here.");
    const first = payout.topUps.find(t => t.id === firstId);
    const second = payout.topUps.find(t => t.id === secondId);
    if (!first || !second || first.completed || second.completed || first.recipientType !== "PLAYER" || second.recipientType !== "PLAYER") throw new Error("Both player top-ups must still be outstanding.");
    if (first.updatedAt.toISOString() !== expectedVersions[firstId] || second.updatedAt.toISOString() !== expectedVersions[secondId]) throw new Error("Payout changed. Refresh and review before correcting.");
    function awards(t: typeof first) {
      if (!t) throw new Error("Missing player.");
      const lines = (t.accountReference ?? "").split(" + ");
      const amounts = lines.map(line => {
        const match = line.match(/£(\d+\.\d{2})$/);
        if (!match) throw new Error("Prize details cannot be safely split.");
        return Math.round(Number(match[1]) * 100);
      });
      if (amounts.reduce((a,b) => a+b,0) !== Math.round(Number(t.amount)*100)) throw new Error("Prize details do not match the player total.");
      return { lines, amounts };
    }
    const a = awards(first), b = awards(second);
    const i = a.lines.indexOf(firstPrize), j = b.lines.indexOf(secondPrize);
    if (i < 0 || j < 0) throw new Error("Select a valid individual prize for each player.");
    const firstAmount = (Math.round(Number(first.amount)*100) - a.amounts[i] + b.amounts[j])/100;
    const secondAmount = (Math.round(Number(second.amount)*100) - b.amounts[j] + a.amounts[i])/100;
    a.lines[i] = secondPrize; b.lines[j] = firstPrize;
    await tx.payoutTopUp.update({ where: { id: first.id }, data: { amount: firstAmount, accountReference: a.lines.join(" + ") } });
    await tx.payoutTopUp.update({ where: { id: second.id }, data: { amount: secondAmount, accountReference: b.lines.join(" + ") } });
    const note = `[${new Date().toISOString()}] Treasurer ${treasurer.id}: ${reason.trim()}. Swapped individual prizes: ${first.recipientName}: ${firstPrize} → ${secondPrize}; ${second.recipientName}: ${secondPrize} → ${firstPrize}. Other prizes unchanged. Totals £${first.amount} → £${firstAmount.toFixed(2)} and £${second.amount} → £${secondAmount.toFixed(2)}.`;
    await tx.payoutRequest.update({ where: { id: payout.id }, data: { approvalNotes: [payout.approvalNotes, note].filter(Boolean).join("\n") } });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  for (const path of ["/payouts/top-ups", "/payouts/history", "/payouts/approval", "/competitions/mens-payouts", "/"]) revalidatePath(path);
}
