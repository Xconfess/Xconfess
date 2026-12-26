// src/stellar/transaction-builder.service.ts
import { Injectable, Logger } from '@nestjs/common';
import * as StellarSDK from '@stellar/stellar-sdk';
import { StellarConfigService } from './stellar-config.service';
import { ITransactionOptions } from './interfaces/stellar-config.interface';
import { redactSecretStrings } from '../utils/redact-secrets';
import { backOffOrFail, isRateLimitError } from './utils/rpc-rate-limit';

@Injectable()
export class TransactionBuilderService {
  private readonly logger = new Logger(TransactionBuilderService.name);

  constructor(private stellarConfig: StellarConfigService) {}

  /**
   * Build a Stellar transaction with operations
   * Applies fee budget checks and backoff if fees exceed policy
   */
  async buildTransaction(
    sourcePublicKey: string,
    operations: any[],
    options?: ITransactionOptions,
  ): Promise<any> {
    const maxFee = this.stellarConfig.getConfig().maxFeeBudget;
    const feeBackoffMs = this.stellarConfig.getConfig().feeBackoffMs;
    const maxRetries = this.stellarConfig.getConfig().maxFeeRetries;

    let attempt = 0;

    while (attempt <= maxRetries) {
      attempt++;

      // Estimate fee
      const feeEstimate = parseInt(await this.estimateFee(operations.length));
      if (feeEstimate > maxFee) {
        if (attempt > maxRetries) {
          const msg = `Transaction fee ${feeEstimate} exceeds max fee budget ${maxFee} after ${maxRetries} retries`;
          this.logger.warn(msg);
          throw new Error(msg);
        }

        this.logger.warn(
          `Transaction fee ${feeEstimate} exceeds max budget ${maxFee}. Backing off for ${feeBackoffMs}ms (attempt ${attempt})`,
        );
        await new Promise((res) => setTimeout(res, feeBackoffMs));
        continue;
      }

      try {
        // Load source account
        const server = this.stellarConfig.getServer();
        const sourceAccount = await server.loadAccount(sourcePublicKey);

        const txBuilder = new StellarSDK.TransactionBuilder(sourceAccount, {
          fee: options?.fee || feeEstimate.toString(),
          networkPassphrase: this.stellarConfig.getNetwork(),
        });

        operations.forEach((op) => txBuilder.addOperation(op));

        if (options?.memo) {
          txBuilder.addMemo(StellarSDK.Memo.text(options.memo));
        }

        if (options?.timebounds) {
          txBuilder.setTimeout(options.timebounds.maxTime);
        } else {
          txBuilder.setTimeout(300);
        }

        return txBuilder.build();
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(
          `Failed to build transaction on attempt ${attempt}: ${message}`,
        );
        if (attempt >= maxRetries) {
          const errMsg = error instanceof Error ? error.message : String(error);
          throw new Error(
            `Transaction build failed after ${attempt} attempts: ${errMsg}`,
          );
        }
        await new Promise((res) => setTimeout(res, feeBackoffMs));
      }
    }
  }

  /**
   * Build a payment transaction
   */
  async buildPaymentTransaction(
    sourcePublicKey: string,
    destinationPublicKey: string,
    amount: string,
    asset: any = StellarSDK.Asset.native(),
    options?: ITransactionOptions,
  ): Promise<any> {
    const paymentOp = StellarSDK.Operation.payment({
      destination: destinationPublicKey,
      asset,
      amount,
    });

    return this.buildTransaction(sourcePublicKey, [paymentOp], options);
  }

  /**
   * Sign transaction with secret key
   */
  signTransaction(transaction: any, secretKey: string): any {
    try {
      const keypair = StellarSDK.Keypair.fromSecret(secretKey);
      transaction.sign(keypair);
      return transaction;
    } catch (error: unknown) {
      // Redacted defensively: the underlying error is derived from the secret
      // key itself and must never be assumed safe to log verbatim.
      const message = redactSecretStrings(
        error instanceof Error ? error.message : String(error),
      );
      this.logger.error(`Failed to sign transaction: ${message}`);
      throw new Error(`Transaction signing failed: ${message}`);
    }
  }

  /**
   * Estimate transaction fee
   */
  async estimateFee(operationsCount: number): Promise<string> {
    try {
      const server = this.stellarConfig.getServer();
      const feeStats = await server.feeStats();
      const baseFee = (feeStats as any).fee_charged.mode || StellarSDK.BASE_FEE;
      return (parseInt(baseFee) * operationsCount).toString();
    } catch {
      return (parseInt(StellarSDK.BASE_FEE) * operationsCount).toString();
    }
  }

  /**
   * Submit transaction to network with bounded retries for transient failures
   */
  async submitTransaction(transaction: any): Promise<any> {
    const maxRetries = this.stellarConfig.getConfig().rpcMaxRetries;
    const baseDelay = this.stellarConfig.getConfig().rpcRetryBaseDelayMs;
    const maxDelay = this.stellarConfig.getConfig().rpcRetryMaxDelayMs;

    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const server = this.stellarConfig.getServer();

      // A timeout is ambiguous: Horizon may have accepted the transaction
      // before the client lost the response. Reuse the signed transaction's
      // stable hash to check acceptance before submitting it again.
      if (attempt > 0) {
        let accepted: StellarSDK.Horizon.ServerApi.TransactionRecord | undefined;
        try {
          const transactionHash = transaction.hash().toString('hex');
          accepted = await server
            .transactions()
            .transaction(transactionHash)
            .call();
        } catch (lookupError: unknown) {
          const status =
            (lookupError as { response?: { status?: number }; status?: number })
              .response?.status ?? (lookupError as { status?: number }).status;
          if (status !== 404) {
            this.logger.debug('Transaction acceptance lookup failed; retrying submission');
          }
        }
        if (accepted) {
          // Horizon also returns transactions that were included but failed.
          if (accepted.successful === false) {
            throw new Error(
              `Transaction failed on chain (non-retryable): ${accepted.hash}`,
            );
          }
          this.logger.log(`Transaction already accepted: ${accepted.hash}`);
          return accepted;
        }
      }

      try {
        const result = await server.submitTransaction(transaction);
        this.logger.log(`Transaction submitted: ${result.hash}`);
        return result;
      } catch (error: unknown) {
        lastError = error;
        if (isRateLimitError(error)) {
          await backOffOrFail(
            'submitTransaction',
            error,
            attempt,
            this.stellarConfig.getConfig(),
            this.logger,
          );
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        const withResponse = error as {
          response?: { data?: { extras?: { result_codes?: unknown } } };
          status?: number;
        };

        // Non-retryable errors: bad auth, malformed, sequence errors
        const resultCodes = withResponse.response?.data?.extras?.result_codes;
        if (resultCodes) {
          const codes = resultCodes as { transaction?: string; operations?: string[] };
          const txCode = codes.transaction;
          if (
            txCode === 'tx_bad_auth' ||
            txCode === 'tx_bad_seq' ||
            txCode === 'tx_malformed' ||
            txCode === 'tx_not_supported'
          ) {
            throw new Error(`Transaction failed (non-retryable): ${JSON.stringify(resultCodes)}`);
          }
        }

        // 400 Bad Request is non-retryable
        if (withResponse.status === 400) {
          throw new Error(`Transaction submission failed: ${message}`);
        }

        // Retryable: network errors, timeouts, 5xx, 429
        const isRetryable =
          !withResponse.status ||
          withResponse.status >= 500 ||
          withResponse.status === 429 ||
          message.toLowerCase().includes('timeout') ||
          message.toLowerCase().includes('econnrefused') ||
          message.toLowerCase().includes('econnreset');

        if (!isRetryable || attempt >= maxRetries) {
          if (withResponse.response?.data?.extras?.result_codes) {
            const codes = withResponse.response.data.extras.result_codes;
            throw new Error(`Transaction failed: ${JSON.stringify(codes)}`);
          }
          throw new Error(`Transaction submission failed: ${message}`);
        }

        const delay = Math.min(baseDelay * Math.pow(2, attempt), maxDelay);
        this.logger.warn(
          `Transaction submission failed (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${delay}ms: ${message}`,
        );
        await new Promise((res) => setTimeout(res, delay));
      }
    }

    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`Transaction submission failed after ${maxRetries + 1} attempts: ${message}`);
  }
}
