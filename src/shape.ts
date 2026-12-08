import type { GalaxusClient } from "./client.js";

/**
 * The storefront returns 20-50 KB of view-model per request. Everything here trims that to the
 * fields an assistant actually reasons about, so tool results stay inside a sane token budget.
 */

/**
 * The shop's delivery-speed gauge (the icon next to the price). The labels are read off live
 * delivery estimates on 2026-11-24: TICK = central warehouse, next day; FULL = 2-3 days;
 * THREE_QUARTER ≈ 1 week; HALF = 1-2 weeks; QUARTER = 2+ weeks; IMMEDIATE = digital download.
 * The detail tool carries the exact dates in `expected_delivery`.
 */
const AVAILABILITY_TEXT: Record<string, string> = {
  IMMEDIATE: "digital, available immediately",
  TICK: "in stock",
  FULL: "ships in a few days",
  THREE_QUARTER: "ships in about a week",
  HALF: "ships in 1-2 weeks",
  QUARTER: "ships in over 2 weeks",
};

function availabilityText(availability: any): string | null {
  const classification =
    availability?.availabilityClassification ?? availability?.realTimeAvailability?.mail?.classification;
  if (!classification) return null;
  return AVAILABILITY_TEXT[classification] ?? classification.toLowerCase().replace(/_/g, " ");
}

/** `DeliveryAt` gives one instant, `DeliveredBetween` a window, `Download` none. */
interface MailDeliveryEstimation {
  expectedAtCustomer?: { from: string; to: string } | null;
  expectedDeliveryAt?: string | null;
}

function expectedDelivery(estimation: MailDeliveryEstimation | null | undefined): { from: string; to: string } | null {
  if (estimation?.expectedAtCustomer) {
    return { from: estimation.expectedAtCustomer.from, to: estimation.expectedAtCustomer.to };
  }
  if (estimation?.expectedDeliveryAt) {
    return { from: estimation.expectedDeliveryAt, to: estimation.expectedDeliveryAt };
  }
  return null;
}

/** Store pickup: each showroom with the time the order can be collected there. */
function pickupLocations(pickup: any) {
  return (pickup?.locations ?? [])
    .map((location: any) => ({
      location: location?.shopSite?.name ?? null,
      ready_at: location?.deliveryEstimation?.collectableAt ?? null,
    }));
}

/**
 * The shop's "warranty and return rates" block: how this brand does within the product's category,
 * next to the category median. Return and warranty-case rates are percentages, repair time is working days.
 * The shop only lists a few brands per score, so `brand` is null when this one is not among them;
 * `is_significant` is the shop's own flag for whether the brand's figure rests on enough data.
 */
function afterSalesScores(scores: any) {
  if (!scores) return null;
  const pick = (group: any) => {
    const own = (group?.mostRelevant ?? []).find((entry: any) => entry?.isCurrentBrand);
    return { brand: own?.score ?? null, is_significant: own?.isSignificant ?? null, category_median: group?.bounds?.median ?? null };
  };
  return {
    return_rate_pct: pick(scores.returnScores),
    warranty_case_rate_pct: pick(scores.warrantyScores),
    warranty_repair_working_days: pick(scores.throughputTimeScores),
  };
}

export interface ProductSummary {
  id: number;
  name: string;
  brand: string | null;
  price: number | null;
  currency: string | null;
  was_price: number | null;
  discount_pct: number | null;
  rating: number | null;
  rating_count: number | null;
  availability: string | null;
  category: string | null;
  category_id: number | null;
  url: string | null;
}

export function shapeProductSummary(node: any, client: GalaxusClient): ProductSummary | null {
  if (!node) return null;
  const price = node.price?.amountInclusive ?? null;
  const wasPrice = node.insteadOfPrice?.amountInclusive ?? null;
  const properties = node.nameExtensions?.properties ?? null;
  const rating = node.ratingSummary?.ratingCount ? node.ratingSummary.averageRating : null;

  return {
    id: node.databaseId ?? null,
    name: properties ? `${node.name} (${properties})` : node.name,
    brand: node.brand?.name ?? null,
    price,
    currency: node.price?.currency ?? null,
    was_price: wasPrice,
    discount_pct: price && wasPrice && wasPrice > price ? Math.round((1 - price / wasPrice) * 100) : null,
    rating,
    rating_count: node.ratingSummary?.ratingCount ?? null,
    availability: availabilityText(node.availability),
    category: node.productType?.name ?? null,
    category_id: node.productType?.databaseId ?? null,
    url: client.absoluteUrl(node.relativeUrl),
  };
}

export function shapeProductList(edges: any[] | undefined, client: GalaxusClient): ProductSummary[] {
  return (edges ?? [])
    .map((edge) => shapeProductSummary(edge?.node?.product ?? edge?.node, client))
    .filter((p): p is ProductSummary => p !== null && p.id != null);
}

/**
 * Facets are how an assistant discovers what it can filter on next: the identifiers returned here
 * feed straight back into the `filters` argument of the search and browse tools.
 */
export function shapeFilters(filterEdges: any[] | undefined, maxOptions = 8) {
  return (filterEdges ?? [])
    .map((edge) => edge?.node)
    .filter(Boolean)
    .map((node: any) => {
      const base = { id: node.identifier, name: node.title };
      if (node.__typename === "RangeFilter") {
        return { ...base, type: "range" as const, min: node.min, max: node.max, unit: node.unitName ?? null };
      }
      const options = [...(node.pinnedOptions ?? []), ...(node.commonOptions ?? []), ...(node.options ?? [])]
        .slice(0, maxOptions)
        .map((o: any) => ({ id: o.optionIdentifier, name: o.title ?? o.optionIdentifier, count: o.count }));
      if (!options.length) return null;
      return { ...base, type: node.__typename === "RatingFilter" ? ("rating" as const) : ("checkbox" as const), options };
    })
    .filter(Boolean);
}

/** Specification values are a typed union — flatten each variant to a plain string. */
function specValueToText(value: any): string | null {
  if (!value) return null;
  switch (value.__typename) {
    case "ProductSpecificationTextValue":
      return value.text ?? null;
    case "ProductSpecificationBrandValue":
      return value.brand?.name ?? null;
    case "ProductSpecificationProductTypeValue":
      return value.productType?.name ?? null;
    case "ProductSpecificationReleaseDateValue":
      return value.releasedAt ?? null;
    default:
      return value.text ?? value.name ?? null;
  }
}

function specsToRecord(specifications: any[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const spec of specifications ?? []) {
    const text = specValueToText(spec?.value);
    if (spec?.title && text) out[spec.title] = text;
  }
  return out;
}

function shapePriceHistory(priceHistory: any) {
  const summary = priceHistory?.summary;
  if (!summary) return null;
  const low = summary.fluctuation?.low?.amountInclusive ?? null;
  const high = summary.fluctuation?.high?.amountInclusive ?? null;
  if (low === null && high === null) return null;
  return {
    trend: summary.type ?? null,
    fluctuation: summary.fluctuation?.type ?? null,
    lowest: low,
    highest: high,
    has_history_older_than_3_months: priceHistory.hasHistoryOlderThan3Months ?? null,
  };
}

export function shapeProductDetail(product: any, client: GalaxusClient) {
  if (!product) return null;
  const summary = shapeProductSummary(product, client)!;
  const mail = product.availability?.realTimeAvailability?.mail;

  return {
    ...summary,
    gtin: product.gtin ?? null,
    merchant: product.merchant?.name ?? null,
    marketplace: product.offer?.shopOfferType === "MARKETPLACE",
    stock_count: mail?.stockStatus?.availableQuantity ?? null,
    expected_delivery: expectedDelivery(mail?.deliveryEstimation),
    pickup: pickupLocations(product.availability?.realTimeAvailability?.pickup),
    sales_rank_in_category: product.salesRankInProductType ?? null,
    highlights: (product.summary?.content ?? [])
      .map((item: any) => [item?.title, item?.description].filter(Boolean).join(": "))
      .filter(Boolean),
    after_sales: afterSalesScores(product.afterSalesScores),
    breadcrumbs: (product.productType?.breadcrumbs ?? []).map((b: any) => b?.name).filter(Boolean),
    description: product.description ?? null,
    key_specs: specsToRecord(product.keySpecificationGroup?.specifications),
    specifications: (product.specificationGroups?.edges ?? []).reduce(
      (acc: Record<string, Record<string, string>>, edge: any) => {
        const group = edge?.node;
        const specs = specsToRecord(group?.specifications);
        if (group?.name && Object.keys(specs).length) acc[group.name] = specs;
        return acc;
      },
      {},
    ),
    price_history: shapePriceHistory(product.priceHistory),
    energy_efficiency: product.energyEfficiency?.energyEfficiencyLabel ?? null,
    warranty: (product.warranties ?? []).map((w: any) => w?.description).filter(Boolean).join("; ") || null,
    return_policy: product.returnPolicy?.description ?? null,
    variants: (product.variantGroups?.edges ?? []).flatMap((groupEdge: any) => {
      const group = groupEdge?.node;
      return (group?.variants?.edges ?? []).slice(0, 15).map((variantEdge: any) => ({
        group: group?.title ?? null,
        value: variantEdge?.node?.title ?? null,
        id: variantEdge?.node?.product?.databaseId ?? null,
        price: variantEdge?.node?.product?.price?.amountInclusive ?? null,
      }));
    }),
    images: (product.galleryImages?.edges ?? [])
      .slice(0, 5)
      .map((edge: any) => client.imageUrl(edge?.node?.relativeUrl))
      .filter(Boolean),
    questions: product.questionSummary?.questionCount ?? null,
    test_reports: product.testReports?.totalCount ?? null,
  };
}
