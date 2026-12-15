import {
  type ProviderClientContext,
  type ProviderConfig,
  type TranslationSettings,
  translateWithRouter,
  verifyProviderPolicy,
} from "@manglify/shared/ai";
import type { RenderPlanRegionInput } from "@manglify/shared/layout";
import {
  assembleSeamTranslation,
  composeSeamStripPngBytes,
  type OcrWorkerConfig,
  planSeamStrip,
  requestWorkerOcr,
  resolveOcrWorkerPolicy,
  sortRegionsInReadingOrder,
} from "@manglify/shared/pipeline";
import type { DecodedPageAsset } from "./canvas-helper.js";

export interface SeamPairTranslationOutput {
  topRegions: RenderPlanRegionInput[];
  bottomRegions: RenderPlanRegionInput[];
  logicalLineCount: number;
  mergedSeamCount: number;
  detectedLanguage: string;
}

export async function translateVerticalSeamPair(params: {
  topAsset: DecodedPageAsset;
  bottomAsset: DecodedPageAsset;
  ocrWorker: OcrWorkerConfig;
  translation: TranslationSettings;
  providers: Record<string, ProviderConfig>;
  providerContext: ProviderClientContext;
  signal?: AbortSignal | undefined;
}): Promise<SeamPairTranslationOutput> {
  const { topAsset, bottomAsset, ocrWorker, translation, providers, providerContext, signal } =
    params;

  // Enforce policies before any outbound worker/provider calls
  resolveOcrWorkerPolicy(ocrWorker, translation.network);
  const primaryProvider = providers[translation.primaryProviderId];
  if (!primaryProvider) {
    throw new Error(`Provider "${translation.primaryProviderId}" not configured.`);
  }
  verifyProviderPolicy(primaryProvider, providerContext, "text", signal);

  const topSource = {
    sourceId: topAsset.sourceId,
    generation: topAsset.generation,
    width: topAsset.width,
    height: topAsset.height,
  };
  const bottomSource = {
    sourceId: bottomAsset.sourceId,
    generation: bottomAsset.generation,
    width: bottomAsset.width,
    height: bottomAsset.height,
  };

  const stripPlan = planSeamStrip(topSource, bottomSource, {
    allowNeighborSeam: true,
    readingDirection: "vertical-strip",
  });
  if (!stripPlan) {
    throw new Error("Unable to plan vertical seam strip between incompatible pages.");
  }

  const stripBytes = await composeSeamStripPngBytes(
    stripPlan,
    topAsset.imageElement,
    bottomAsset.imageElement,
  );

  const [topOcr, bottomOcr, stripOcr] = await Promise.all([
    requestWorkerOcr(
      topAsset.imageBytes,
      topAsset.mimeType,
      ocrWorker,
      translation.network,
      undefined,
      signal,
    ),
    requestWorkerOcr(
      bottomAsset.imageBytes,
      bottomAsset.mimeType,
      ocrWorker,
      translation.network,
      undefined,
      signal,
    ),
    requestWorkerOcr(stripBytes, "image/png", ocrWorker, translation.network, undefined, signal),
  ]);

  const assembled = assembleSeamTranslation({
    topSource,
    bottomSource,
    stripPlan,
    topOcr,
    bottomOcr,
    stripOcr,
  });

  if (assembled.linesToTranslate.length === 0) {
    return {
      topRegions: [],
      bottomRegions: [],
      logicalLineCount: 0,
      mergedSeamCount: 0,
      detectedLanguage: stripOcr.detectedLanguage,
    };
  }

  const effectiveLang =
    ocrWorker.options.sourceLang === "auto" && stripOcr.detectedLanguage !== "unknown"
      ? stripOcr.detectedLanguage
      : ocrWorker.options.sourceLang;

  const routerResult = await translateWithRouter(
    {
      pageId: `${topAsset.sourceId}+${bottomAsset.sourceId}`,
      sourceLang: effectiveLang,
      targetLang: "en",
      readingDirection: "vertical-strip",
      lines: assembled.linesToTranslate.map((item) => ({
        id: item.logicalId,
        text: item.sourceText,
      })),
      glossary: { seriesId: "demo", terms: [] },
      context: [],
    },
    translation,
    providers,
    providerContext,
    signal,
  );

  const toRenderInputs = (seeds: typeof assembled.topRegionSeeds): RenderPlanRegionInput[] => {
    const ordered = sortRegionsInReadingOrder(seeds, {
      readingDirection: "vertical-strip",
    });
    return ordered.map(({ region: seed, orderIndex }) => {
      const prov = routerResult.provenanceById[seed.logicalId];
      const translated = prov?.status === "translated" ? prov.text : undefined;
      return {
        id: seed.id,
        workerRegionId: seed.workerRegionId,
        kind: seed.kind,
        vertical: seed.vertical,
        textBox: seed.textBox,
        ...(seed.innerBox !== undefined ? { innerBox: seed.innerBox } : {}),
        ...(seed.fillHex !== undefined ? { fillHex: seed.fillHex } : {}),
        sourceText: seed.sourceText,
        ...(translated !== undefined ? { translatedText: translated } : {}),
        status: prov?.status === "translated" ? "translated" : "failed",
        confidence: seed.confidence,
        ...(prov?.providerId !== undefined ? { providerId: prov.providerId } : {}),
        ...(prov?.model !== undefined ? { model: prov.model } : {}),
        orderIndex,
        ...(seed.seamClip !== undefined ? { seamClip: seed.seamClip } : {}),
      };
    });
  };

  return {
    topRegions: toRenderInputs(assembled.topRegionSeeds),
    bottomRegions: toRenderInputs(assembled.bottomRegionSeeds),
    logicalLineCount: assembled.linesToTranslate.length,
    mergedSeamCount: assembled.resolution.logicalRegions.filter((r) => r.isSeamMerged).length,
    detectedLanguage: stripOcr.detectedLanguage,
  };
}
