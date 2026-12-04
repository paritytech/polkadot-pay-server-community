import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders";
import { compact, decAnyMetadata, Enum } from "@polkadot-api/substrate-bindings";
import { ss58Address } from "@polkadot-labs/hdkd-helpers";

import { blake2_256 } from "./scale";

/** Runtime facts the extension pipeline commits to (`CheckSpecVersion`, `CheckTxVersion`, `CheckGenesis`). */
export type GeneralTxContext = {
  /** SCALE-encoded runtime metadata (v15 or v16) of the block the transaction is built against. */
  metadata: Uint8Array;
  genesisHash: string;
  specVersion: number;
  transactionVersion: number;
};

export type GeneralTxSigner = {
  publicKey: Uint8Array;
  /** sr25519 signature over the given 32-byte message. */
  sign: (message: Uint8Array) => Uint8Array;
};

const VERIFY = "VerifyMultiSignature";

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

/**
 * Build an extrinsic-v5 general transaction authenticated by `VerifyMultiSignature`.
 *
 * Coinage coins hold no native balance, so a v4 signed transaction fails fee
 * payment (`Invalid(Payment)`): its signed origin reaches `ChargeAssetTxPayment`.
 * In the runtime's general-transaction pipeline `VerifyMultiSignature` and
 * `AsCoinage` run first, turning the origin into the coin before the fee
 * extension sees it. `originValues` holds the explicit values of the origin
 * extensions (`AsCoinage: Enum("AsCoin")`, the rest `None`/defaults).
 *
 * The signature covers `blake2_256` of the extension's inherited implication:
 * `extension_version ++ call ++ explicit(following) ++ implicit(following)`.
 */
export function buildGeneralTransaction(
  ctx: GeneralTxContext,
  callBytes: Uint8Array,
  signer: GeneralTxSigner,
  originValues: Record<string, unknown>,
): Uint8Array {
  const md = decAnyMetadata(ctx.metadata).metadata;
  if (md.tag !== "v15" && md.tag !== "v16") throw new Error(`unsupported metadata ${md.tag}`);
  const extrinsic = md.value.extrinsic as unknown as {
    signedExtensions: { identifier: string; type: number; additionalSigned: number }[];
    signedExtensionsByVersion?: [number, number[]][];
  };
  const pipeline = (extrinsic.signedExtensionsByVersion ?? []).find(([, indices]) =>
    indices.some((i) => extrinsic.signedExtensions[i]?.identifier === VERIFY),
  );
  if (!pipeline) throw new Error(`runtime has no transaction-extension version with ${VERIFY}`);
  const [extensionVersion, indices] = pipeline;
  const extensions = indices.map((i) => extrinsic.signedExtensions[i]!);

  const dynamic = getDynamicBuilder(getLookupFn(md.value as never));
  const encode = (typeId: number, value: unknown): Uint8Array => dynamic.buildDefinition(typeId).enc(value as never);

  const explicitValue = (id: string): unknown => {
    switch (id) {
      case "CheckMortality":
        return Enum("Immortal");
      case "CheckNonce":
        return 0;
      case "ChargeAssetTxPayment":
        return { tip: 0n, asset_id: undefined };
      case "ChargeTransactionPayment":
        return 0n;
      case "CheckMetadataHash":
        return Enum("Disabled");
      default:
        return originValues[id];
    }
  };
  const implicitValue = (id: string): unknown => {
    switch (id) {
      case "CheckSpecVersion":
        return ctx.specVersion;
      case "CheckTxVersion":
        return ctx.transactionVersion;
      case "CheckGenesis":
      case "CheckMortality":
        return ctx.genesisHash;
      default:
        return undefined;
    }
  };

  const explicit = extensions.map((e) => (e.identifier === VERIFY ? new Uint8Array() : encode(e.type, explicitValue(e.identifier))));
  const implicit = extensions.map((e) => encode(e.additionalSigned, implicitValue(e.identifier)));
  const at = extensions.findIndex((e) => e.identifier === VERIFY);
  const implication = concat(
    Uint8Array.of(extensionVersion),
    callBytes,
    ...explicit.slice(at + 1),
    ...implicit.slice(at + 1),
  );
  const signature = signer.sign(blake2_256(implication));
  explicit[at] = encode(
    extensions[at]!.type,
    Enum("Signed", {
      signature: Enum("Sr25519", "0x" + Buffer.from(signature).toString("hex")),
      account: ss58Address(signer.publicKey),
    }),
  );

  // Extrinsic v5, general: format byte 0b01_000101, then the extension version.
  const body = concat(Uint8Array.of(0x45, extensionVersion), ...explicit, callBytes);
  return concat(compact.enc(body.length), body);
}
