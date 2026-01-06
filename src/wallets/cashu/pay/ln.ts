import { MeltQuoteState } from "@cashu/cashu-ts";
import { NDKCashuWallet } from "../wallet/index.js";
import { getBolt11Amount } from "../../../utils/ln.js";
import { WalletOperation } from "../wallet/effect.js";
import { calculateFee } from "../wallet/fee.js";
import { NDKPaymentConfirmationLN } from "@nostr-dev-kit/ndk";
import { consolidateMintTokens } from "../validate.js";

function delay(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatErrorMessage(error: unknown): string {
    if (error == null) return "Unknown error";
    if (typeof error === "string") return error;

    if (error instanceof Error) {
        const anyError = error as any;
        const status = typeof anyError.status === "number" ? anyError.status : undefined;
        const message = error.message || error.name;
        if (status !== undefined) {
            const statusPrefix = `HTTP ${status}`;
            if (message.includes(statusPrefix)) return message;
            return `${statusPrefix}${message ? ` ${message}` : ""}`.trim();
        }

        return message;
    }

    try {
        return JSON.stringify(error, Object.getOwnPropertyNames(error as object), 2);
    } catch {
        return String(error);
    }
}

/**
 * Pay a Lightning Network invoice with a Cashu wallet.
 *
 * @param wallet - The Cashu wallet to use for the payment.
 * @param pr - The Lightning Network payment request (invoice) to pay.
 * @param { amount, unit } - The intended amount and unit to pay. -- Intended amount could be what we wanted to pay and the amount in the bolt11 might have a fee.
 * @returns A Promise that resolves to the payment preimage as a string if successful, or null if the payment fails.
 */
export async function payLn(
    wallet: NDKCashuWallet,
    pr: string,
    { amount, unit }: { amount?: number; unit?: string } = {}
): Promise<WalletOperation<NDKPaymentConfirmationLN> | null> {
    let invoiceAmount = getBolt11Amount(pr);
    if (!invoiceAmount) throw new Error("invoice amount is required");

    invoiceAmount = invoiceAmount / 1000; // msat

    if (amount && unit) {
        if (unit === "msat") {
            amount = amount / 1000;
        }
    }

    const eligibleMints = wallet.getMintsWithBalance(invoiceAmount);

    if (!eligibleMints.length) {
        return null;
    }

    for (const mint of eligibleMints) {
        try {
            const result = await executePayment(mint, pr, amount ?? invoiceAmount, wallet);
            if (result) {
                if (amount) {
                    result.fee = calculateFee(
                        amount,
                        result.proofsChange?.destroy ?? [],
                        result.proofsChange?.store ?? []
                    );
                }
                return result;
            }
        } catch (error: any) {
            const formatted = formatErrorMessage(error);
            console.log("Failed to execute payment for mint %s: %s", mint, formatted);
            wallet.warn(`Failed to execute payment with mint ${mint}: ${formatted}`);
        }
    }

    return null;
}

/**
 * Attempts to pay using a selected set of Cashu tokens.
 *
 * @param selection - The TokenSelection object containing the chosen proofs and quote for the payment.
 * @param pr - The Lightning Network payment request (invoice) to pay.
 * @param wallet - The NDKCashuPay wallet instance.
 * @param debug - The debug function for logging.
 * @returns A Promise that resolves to the payment preimage as a string if successful, or null if the payment fails.
 *
 * @throws Will throw an error if the payment fails due to network issues or other problems.
 *
 * This function performs the following steps:
 * 1. Creates a new CashuWallet instance for the specific mint.
 * 2. Attempts to pay the Lightning invoice using the selected proofs.
 * 3. If successful, it rolls over any change proofs.
 * 4. If the proofs are already spent, it rolls over the selection without change.
 * 5. Logs the process and any errors for debugging purposes.
 */
async function executePayment(
    mint: string,
    pr: string,
    amountWithoutFees: number,
    wallet: NDKCashuWallet
): Promise<WalletOperation<NDKPaymentConfirmationLN> | null> {
    const cashuWallet = await wallet.getCashuWallet(mint, wallet.bip39seed);
    const currentCounterEntry = await wallet.state.getCounterEntryFor(cashuWallet.mint);

    try {
        const meltQuote = await cashuWallet.createMeltQuote(pr);
        const amountToSend = meltQuote.amount + meltQuote.fee_reserve;

        const availableMintProofs = wallet.state.getProofs({ mint, onlyAvailable: true });
        const availableAmount = availableMintProofs.reduce((acc, proof) => acc + proof.amount, 0);
        if (availableAmount < amountToSend) {
            wallet.warn(`Insufficient balance at mint ${mint} (need ${amountToSend} sats incl. fee reserve)`);
            return null;
        }

        const availableProofCs = new Set(availableMintProofs.map((proof) => proof.C));
        const counter = wallet.bip39seed ? currentCounterEntry.counter ?? 0 : undefined;

        const sendResult = await cashuWallet.send(amountToSend, availableMintProofs, {
            includeFees: true,
            proofsWeHave: availableMintProofs,
            counter,
        });

        const swapOutputs = [...sendResult.send, ...sendResult.keep];
        const swapNewOutputsCount = swapOutputs.filter((proof) => !availableProofCs.has(proof.C)).length;

        const meltCounter =
            wallet.bip39seed && counter !== undefined ? counter + swapNewOutputsCount : undefined;

        const meltResult = await cashuWallet.meltProofs(meltQuote, sendResult.send, {
            counter: meltCounter,
        });

        let quote = meltResult.quote;
        if (quote.state === MeltQuoteState.PENDING) {
            const quoteId = quote.quote;
            const start = Date.now();
            while (Date.now() - start < 60_000) {
                await delay(1500);
                quote = await cashuWallet.checkMeltQuote(quoteId);
                if (quote.state !== MeltQuoteState.PENDING) break;
            }
        }

        const outputsCount = swapNewOutputsCount + meltResult.change.length;
        if (wallet.bip39seed && outputsCount > 0) {
            await wallet.incrementDeterministicCounter(currentCounterEntry.counterKey, outputsCount);
        }

        const finalProofs = [...sendResult.keep, ...meltResult.change];
        const finalProofCs = new Set(finalProofs.map((proof) => proof.C));

        const destroy = availableMintProofs.filter((proof) => !finalProofCs.has(proof.C));
        const store = finalProofs.filter((proof) => !availableProofCs.has(proof.C));

        const proofsChange = {
            mint,
            store,
            destroy,
        };

        const updateRes = await wallet.state.update(proofsChange);

        if (quote.state !== MeltQuoteState.PAID) {
            const detail =
                typeof (quote as any).detail === "string"
                    ? (quote as any).detail
                    : typeof (quote as any).error === "string"
                      ? (quote as any).error
                      : undefined;

            wallet.warn(
                `LN payment not paid (${quote.state}) via mint ${mint}${detail ? `: ${detail}` : ""}`
            );
            return null;
        }

        return {
            result: {
                preimage: quote.payment_preimage ?? "",
            },
            proofsChange,
            stateUpdate: updateRes,
            mint,
            fee: calculateFee(amountWithoutFees, destroy, store),
        };
    } catch (e) {
        if (e instanceof Error) {
            console.log("Failed to pay with mint %s: %s", mint, e.message);
            if (e.message.match(/already spent/i)) {
                console.log("Proofs already spent, consolidate mint tokens");
                setTimeout(() => {
                    consolidateMintTokens(mint, wallet);
                }, 2500);
            } else {
                throw e;
            }
        }

        return null;
    }
}
