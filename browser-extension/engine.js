import { PROMOTIONS_URL, canonicalProductUrl, selectWeeklyPcGames, isOwnedCta,
  isAllowedFreeCta, isZeroPriceText, isVerifiedZeroCheckout, checkoutFailureReason } from './rules.js';

// This function runs in the extension's isolated world, only in its own tab.
// It returns price and state evidence; no cookies, credentials or account names.
export function pageAction(action, game) {
  const visible = el => !!el && el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
  const text = el => (el?.innerText || '').trim();
  const normalize = value => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const canonical = value => {
    try {
      const url = new URL(value);
      const slug = url.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?p\/([a-z0-9-]+)\/?$/i)?.[1];
      return url.protocol === 'https:' && url.hostname === 'store.epicgames.com' &&
        !url.search && !url.hash && slug ? `https://store.epicgames.com/p/${slug.toLowerCase()}` : null;
    } catch { return null; }
  };
  const zero = value => {
    value = String(value || '').replace(/\u00a0/g, ' ').trim();
    if (/^(free|免费|kostenlos|gratuit|gratis)$/i.test(value)) return true;
    value = value.replace(/(?:\b(?:USD|EUR|GBP|CNY|RMB|JPY|HKD|TWD|CAD|AUD|KRW|INR|BRL|RUB)\b|CN¥|US\$|HK\$|NT\$|R\$|[$€£¥￥₽₩₹])/gi, '').trim();
    return /^0+(?:[.,]0{1,3})?$/.test(value);
  };
  const validId = value => typeof value === 'string' && /^[a-z0-9-]+$/i.test(value);
  const visibleNonStrikeText = node => {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    if (/^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE|S|DEL)$/i.test(node.tagName)) return '';
    if (!visible(node)) return '';
    let out = '';
    for (const child of node.childNodes || []) {
      const chunk = visibleNonStrikeText(child);
      if (chunk) out += (out ? ' ' : '') + chunk;
    }
    return out;
  };
  const hasNonZeroMoney = source => {
    const clean = String(source || '').replace(/\u00a0/g, ' ');
    const patterns = [
      /(?:CN¥|US\$|HK\$|NT\$|R\$|[$€£¥￥₽₩₹]|\b(?:USD|EUR|GBP|CNY|RMB|JPY|HKD|TWD|CAD|AUD|KRW|INR|BRL|RUB)\b)\s*([0-9][0-9,]*(?:[.,][0-9]{1,3})?)/gi,
      /([0-9][0-9,]*(?:[.,][0-9]{1,3})?)\s*(?:CN¥|US\$|HK\$|NT\$|R\$|[$€£¥￥₽₩₹]|\b(?:USD|EUR|GBP|CNY|RMB|JPY|HKD|TWD|CAD|AUD|KRW|INR|BRL|RUB)\b)/gi,
    ];
    for (const pattern of patterns) {
      for (const match of clean.matchAll(pattern)) {
        if (/[1-9]/.test(match[1].replace(/[.,]/g, ''))) return true;
      }
    }
    return false;
  };
  const hasPaymentControls = root => {
    for (const el of root.querySelectorAll('input, select')) {
      if (!visible(el)) continue;
      if (el.tagName === 'SELECT') return true;
      const type = String(el.getAttribute('type') || 'text').toLowerCase();
      if (!['hidden', 'checkbox', 'button', 'submit'].includes(type)) return true;
    }
    return false;
  };
  const stripStoreSuffix = value => String(value || '')
    .replace(/\s*[|\-–—]\s*(?:Epic Games Store|Epic\s*游戏商城|Epic Games).*$/i, '')
    .trim();
  const collectProductTitles = identity => {
    const titles = [];
    const push = value => {
      const cleaned = stripStoreSuffix(value);
      if (cleaned && !titles.some(existing => normalize(existing) === normalize(cleaned))) {
        titles.push(cleaned.slice(0, 200));
      }
    };
    if (identity?.name) push(identity.name);
    for (const selector of ['meta[property="og:title"]', 'meta[name="twitter:title"]']) {
      const content = document.querySelector(selector)?.getAttribute('content');
      if (content) push(content);
    }
    const headings = [...document.querySelectorAll('main h1')].filter(el => visible(el) && !el.closest('[role="dialog"]'));
    if (headings.length === 1) push(text(headings[0]));
    return titles;
  };
  // Holiday Sale activity entries use a vault namespace and an English title
  // while the localized product page and checkout use the real catalog
  // namespace/offer pair and localized title. Epic exposes both in the
  // same-origin Product JSON-LD; bind only to this exact canonical game URL
  // and reject ambiguous or conflicting entries.
  const productIdentity = () => {
    const candidates = [];
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      const source = script.textContent || '';
      if (!/\bProduct\b/.test(source) || !/\bsku\b/.test(source)) continue;
      let parsed;
      try { parsed = JSON.parse(source); } catch { continue; }
      const items = Array.isArray(parsed) ? parsed : [parsed,
        ...(Array.isArray(parsed?.['@graph']) ? parsed['@graph'] : [])];
      for (const item of items) {
        const type = item?.['@type'];
        const types = Array.isArray(type) ? type : [type];
        if (!types.includes('Product')) continue;
        const page = canonical(item.url || item['@id']);
        const sku = typeof item.sku === 'string' ? item.sku.trim() : '';
        const match = sku.match(/^([a-z0-9-]+):([a-z0-9-]+)$/i);
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        if (page !== canonical(location.href) || !match || !name) continue;
        candidates.push({ namespace: match[1], offerId: match[2], name });
      }
    }
    const byTitle = candidates.filter(entry => normalize(entry.name).includes(normalize(game.title)));
    const pool = byTitle.length ? byTitle : candidates;
    const uniqueKeys = new Set(pool.map(entry => `${entry.namespace}:${entry.offerId}`));
    if (uniqueKeys.size !== 1) return null;
    return pool[0];
  };
  const checkoutNamespace = () => game.checkoutNamespace || game.namespace;
  const checkoutOfferIds = () => game.checkoutNamespace
    ? new Set(Array.isArray(game.checkoutOfferIds) ? game.checkoutOfferIds : [])
    : new Set([game.id, ...(Array.isArray(game.offerIds) ? game.offerIds : [])]);
  // Read only static assignments from the server-rendered checkout document.
  // Never evaluate page scripts or depend on React internals / the main world.
  // Reject missing, duplicate, oversized or nonliteral assignments.
  const inlineLiteral = name => {
    const values = [];
    for (const script of document.querySelectorAll('script:not([src])')) {
      const source = script.textContent || '';
      if (source.length > 250000) {
        if (source.includes(name)) return null;
        continue;
      }
      const pattern = new RegExp(`(?:^|[;\\r\\n])\\s*window\\.${name}\\s*=\\s*`, 'g');
      for (const match of source.matchAll(pattern)) {
        const start = match.index + match[0].length;
        let quote = '', end = start;
        for (; end < source.length; end++) {
          const char = source[end];
          if (quote) {
            if (char === '\\') end++;
            else if (char === quote) quote = '';
          } else if (char === '"' || char === "'") quote = char;
          else if (char === ';') break;
        }
        values.push(end < source.length ? source.slice(start, end).trim() : null);
      }
    }
    return values.length === 1 ? values[0] : null;
  };
  const pageUrl = new URL(location.href);
  const safeUrl = new URL(pageUrl);
  if (safeUrl.pathname === '/checkout') safeUrl.searchParams.delete('purchaseToken');
  const body = (document.body?.innerText || '').slice(0, 60000);
  const blocked = /one more step|please complete a security check|verify you are human|验证您是真人/i.test(body) ||
    [...document.querySelectorAll('iframe[src*="hcaptcha"], iframe[src*="recaptcha"], iframe[src*="challenges.cloudflare.com"]')].some(visible);
  if (blocked) return { challenge: true };
  const allowedGet = /^(get|claim|claim now|get for free|free|获取|领取|免费|免费获取|免费领取)$/i;
  const ownedPattern = /^(?:in library|in your library|owned|already owned|in der bibliothek|in bibliothek|dans la biblioth[eè]que|en la biblioteca|nella libreria|在库中|已在库中|已拥有|已在游戏库中|在游戏库中)$/i;
  const nav = document.querySelector('egs-navigation');
  const legacySelector = 'button[data-testid="purchase-cta-button"]';
  // The redesigned store removed purchase-cta-button. Match its primary
  // sidebar component without pinning a generated CSS hash; never select an
  // arbitrary Get/Gift button from a recommendation or an add-on card.
  const sidebarSelector = 'main section[class*="_sidebar_"]';
  const hasSidebarSection = !!document.querySelector(sidebarSelector);
  const primarySelector = `${legacySelector}, ${sidebarSelector} button[class*="_sidebarBuyButton_"]`;
  let candidates = [...document.querySelectorAll(primarySelector)]
    .filter(el => visible(el) && !el.closest('[role="dialog"]'));
  let semanticFallback = false;
  if (candidates.length === 0 && !hasSidebarSection && canonical(location.href) === game.url) {
    // Semantic fallback if Epic renames sidebar CSS modules altogether:
    // require a sole visible Get/Owned primary button inside <main> outside
    // recommendation articles and dialogs.
    const fallbackButtons = [...document.querySelectorAll('main button')]
      .filter(el => visible(el) && !el.closest('[role="dialog"], article'))
      .filter(el => {
        const label = text(el);
        return allowedGet.test(label) || ownedPattern.test(label);
      });
    if (fallbackButtons.length === 1) {
      candidates = fallbackButtons;
      semanticFallback = true;
    }
  }
  const button = candidates.length === 1 ? candidates[0] : null;
  const sidebar = button?.closest(sidebarSelector);
  const freeTexts = new Set();
  if (sidebar) {
    const groups = [...sidebar.querySelectorAll('[role="group"][class*="_sidebarPrice_"]')].filter(visible);
    const prices = groups.length === 1
      ? [...groups[0].querySelectorAll('[class*="_currentPrice_"]')].filter(visible) : [];
    // The original price, sale description, gift and DLC prices cannot prove
    // this game's current price. Missing or ambiguous evidence fails closed.
    if (prices.length === 1) freeTexts.add(text(prices[0]));
  } else if (semanticFallback && button) {
    let scope = button.parentElement;
    for (let depth = 0; scope && depth < 5; depth++, scope = scope.parentElement) {
      if (scope.tagName === 'BODY' || scope.tagName === 'MAIN' || text(scope).length > 800) break;
      const scopeText = visibleNonStrikeText(scope);
      if (hasNonZeroMoney(scopeText)) {
        freeTexts.clear();
        break;
      }
      for (const el of scope.querySelectorAll('span, div, p')) {
        if (!el.children.length && visible(el) && !el.closest('s, del, button') && zero(text(el))) {
          freeTexts.add(text(el));
        }
      }
      if (freeTexts.size > 0) break;
    }
  } else {
    let scope = button?.parentElement;
    for (let depth = 0; scope && depth < 6; depth++, scope = scope.parentElement) {
      if (scope.tagName === 'BODY' || scope.querySelectorAll(legacySelector).length !== 1 || text(scope).length > 2000) break;
      for (const el of scope.querySelectorAll('[data-testid*="price" i], [data-component*="price" i], [class*="price" i]')) {
        if (visible(el)) freeTexts.add(text(el));
      }
      for (const el of scope.querySelectorAll('span,div')) {
        if (!el.children.length && visible(el) && /^(free|免费|kostenlos|gratuit|gratis)$/i.test(text(el))) freeTexts.add(text(el));
      }
    }
  }
  const gateButtons = !button && canonical(location.href) === game.url &&
    /may contain content not appropriate|mature content|age gate|不适合所有年龄|成人内容|可能包含成人/i.test(body)
    ? [...document.querySelectorAll('button')].filter(el => visible(el) && !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true' && !el.closest('[role="dialog"]') &&
        /^(?:continue|继续|view page|查看页面|confirm|确认)$/i.test(text(el)))
    : [];
  const ageGateButton = gateButtons.length === 1 ? gateButtons[0] : null;
  if (action === 'dismiss_gate') {
    if (!ageGateButton) return { dismissed: false };
    ageGateButton.click();
    return { dismissed: true };
  }
  const evidence = {
    url: safeUrl.href, cta: text(button), ready: !!button && !button.disabled && button.getAttribute('aria-disabled') !== 'true',
    loggedIn: nav?.getAttribute('isloggedin') || null, freeTexts: [...freeTexts],
    productIssue: candidates.length > 1 ? 'ambiguous_product_button' : !button ? 'missing_product_button' : null,
    needsLogin: /\/id\/login|\/login(?:\/|$)/i.test(location.pathname),
    ...(ageGateButton ? { ageGate: true } : {}),
  };
  const identity = canonical(location.href) === game.url ? productIdentity() : null;
  const productTitles = canonical(location.href) === game.url ? collectProductTitles(identity) : [];
  if (identity) {
    evidence.productIdentity = { namespace: identity.namespace, offerId: identity.offerId };
    evidence.productTitle = identity.name;
  }
  if (productTitles.length) evidence.productTitles = productTitles;
  if (action === 'get') {
    if (canonical(location.href) !== game.url || evidence.loggedIn !== 'true') return { refused: true, needsLogin: evidence.loggedIn === 'false' };
    if (ownedPattern.test(evidence.cta)) return { owned: true };
    if (!evidence.ready ||
        !allowedGet.test(evidence.cta) || !evidence.freeTexts.some(zero)) return { refused: true };
    button.click();
    return {
      clicked: true,
      ...(identity ? {
        productIdentity: { namespace: identity.namespace, offerId: identity.offerId },
        productTitle: identity.name,
      } : {}),
    };
  }
  // Restrict root-document checkout to a visible dialog. In child frames,
  // only an Epic HTTPS origin and a matching game title can supply an order.
  const orderScopes = window.top === window
    ? [...document.querySelectorAll('[role="dialog"]')].filter(visible)
    : [document.body].filter(Boolean);
  const orderPattern = /^(add to library|place order|添加到库|添加至游戏库|添加到游戏库|下单|获取|zur bibliothek hinzufügen|bestellung abschließen)$/i;
  for (const order of orderScopes) {
    const submit = [...order.querySelectorAll('button')].find(el => visible(el) && !el.disabled &&
      el.getAttribute('aria-disabled') !== 'true' && orderPattern.test(text(el)));
    if (!submit) continue;
    const lines = text(order).split(/[\r\n]+/).map(v => v.trim()).filter(Boolean);
    const totals = [];
    for (let index = 0; index < lines.length; index++) {
      const match = lines[index].match(/^(?:total|order total|总计|合计|总额|gesamt|gesamtbetrag)(?:\s*[:：]\s*|\s+|$)(.*)$/i);
      if (match) totals.push(match[1] || lines[index + 1] || '');
    }
    const totalText = totals.map(value => `Total\n${value}`).join('\n');
    const nonZeroAmount = hasNonZeroMoney(visibleNonStrikeText(order));
    const paymentControls = hasPaymentControls(order);
    const allowedTitles = [game.title, ...(Array.isArray(game.allowedTitles) ? game.allowedTitles : [])]
      .map(normalize).filter(Boolean);
    const orderNorm = normalize(text(order));
    let matchesTitle = allowedTitles.some(titleNorm => orderNorm.includes(titleNorm));
    let verified = !nonZeroAmount && !paymentControls && matchesTitle && totals.length > 0 && totals.every(zero);
    evidence.order = {
      kind: 'total', matchesTitle, totalText,
      ...(nonZeroAmount ? { hasNonZeroAmount: true } : {}),
      ...(paymentControls ? { hasPaymentControls: true } : {}),
    };
    // Captured Windows zh-CN checkout: one adjacent title/price pair, a
    // free-content heading, and "添加到库". There is no Total row. Bind the
    // exception to the exact free-checkout URL and sole API offer, then
    // recompute all DOM evidence again on the later submit invocation.
    if (location.hash === '#/free-checkout') {
      const url = new URL(location.href);
      const names = [...url.searchParams.keys()];
      const allowedNames = new Set(['offers', 'highlightColor', 'lang', 'showNavigation']);
      let matchesOffer = url.origin === 'https://store.epicgames.com' &&
        !url.username && !url.password && !url.port && url.pathname === '/purchase' &&
        names.every(name => allowedNames.has(name)) &&
        new Set(names).size === names.length && url.searchParams.getAll('offers').length === 1 &&
        validId(game.namespace) && validId(game.id) &&
        (() => {
          const offer = url.searchParams.get('offers');
          const prefix = `1-${checkoutNamespace()}-`;
          const offerId = typeof offer === 'string' && offer.startsWith(prefix) && offer.endsWith('--')
            ? offer.slice(prefix.length, -2) : null;
          const ids = checkoutOfferIds();
          return offerId && ids.has(offerId);
        })();
      let identity;
      if (url.pathname === '/checkout') {
        // The token checkout carries offer identity in its server preload,
        // not in the URL. Bind the sole offer to this document's exact token.
        // Only the offer proof leaves the page; token/account data never does.
        const allowed = new Set(['purchaseToken', 'locale']);
        const token = url.searchParams.get('purchaseToken');
        const routeValid = url.origin === 'https://store.epicgames.com' && !url.username && !url.password && !url.port &&
          names.every(name => allowed.has(name)) && new Set(names).size === names.length &&
          url.searchParams.getAll('purchaseToken').length === 1 && /^[a-z0-9._~-]{16,512}$/i.test(token || '');
        try {
          const preload = JSON.parse(inlineLiteral('__epic_web_purchase_dataPreload'));
          const tokenLiteral = inlineLiteral('purchaseToken');
          const boundToken = tokenLiteral?.match(/^(['"])([a-z0-9._~-]{16,512})\1$/i)?.[2];
          const offers = preload?.lineOffers;
          if (routeValid && boundToken === token && Array.isArray(offers) && offers.length === 1) {
            const offer = offers[0];
            if (offer && Array.isArray(offer.ownedSubOffers) && offer.ownedSubOffers.length === 0) {
              identity = { namespace: offer.namespace, offerId: offer.offerId, quantity: offer.quantity, tokenBound: true };
            }
          }
        } catch { /* Unrecognized initialization data cannot authorize an order. */ }
        const allowedOfferIds = checkoutOfferIds();
        const allowVaultFallback = game.isHolidayVault === true && !validId(game.checkoutNamespace);
        const identityValid = allowVaultFallback
          ? validId(identity?.namespace) && validId(identity?.offerId)
          : identity?.namespace === checkoutNamespace() && allowedOfferIds.has(identity?.offerId);
        matchesOffer = identity?.tokenBound === true && identityValid && identity.quantity === 1;
      }
      let itemCards = [...order.querySelectorAll('div')].flatMap(el => {
        const children = [...el.children];
        const content = children.filter(child => text(child));
        const decorations = children.filter(child => !text(child));
        const itemLines = text(el).split(/[\r\n]+/).map(value => value.trim()).filter(Boolean);
        // The live card also has a text-free DIV containing its cover image.
        // Only the two adjacent text spans identify the item and its price;
        // collect every such card before checking the sole expected title.
        if (!visible(el) || content.length !== 2 ||
            !content.every(child => child.tagName === 'SPAN' && visible(child)) ||
            content[0].nextElementSibling !== content[1] || decorations.length > 1 ||
            !decorations.every(child => child.tagName === 'DIV' && child.querySelector('img') &&
              !child.querySelector('a,button,input,select,textarea')) ||
            itemLines.length !== 2 || text(content[0]) !== itemLines[0] || text(content[1]) !== itemLines[1]) return [];
        return [{ titleText: text(content[0]), priceText: text(content[1]) }];
      });
      if (itemCards.length === 0) {
        // Semantic fallback for redesigned free-checkout cards that wrap the
        // title or price in nested elements (<p>/<h3>/<div>) alongside a cover image.
        const semanticCards = [...order.querySelectorAll('div, section, article')].filter(el => {
          if (!visible(el) || !el.querySelector('img') || el.querySelector('a,button,input,select,textarea')) return false;
          const leaves = [...el.querySelectorAll('*')].filter(node =>
            !node.children.length && visible(node) && !node.closest('s, del') && text(node));
          return leaves.length === 2 && /[0-9]/.test(text(leaves[1]));
        }).filter((el, _, all) => !all.some(other => other !== el && el.contains(other)));
        itemCards = semanticCards.map(el => {
          const leaves = [...el.querySelectorAll('*')].filter(node =>
            !node.children.length && visible(node) && !node.closest('s, del') && text(node));
          return { titleText: text(leaves[0]), priceText: text(leaves[1]) };
        });
      }
      const allowedTitleSet = new Set(allowedTitles);
      matchesTitle = itemCards.length === 1 && allowedTitleSet.has(normalize(itemCards[0].titleText));
      const itemPriceText = itemCards.length === 1 ? itemCards[0].priceText : '';
      const freeNoticePattern = /(?:这是免费内容|免费内容.*添加到库|this is free content|free content.*add to library|dies sind kostenlose inhalte|ce contenu est gratuit|este contenido es gratuito|questo contenuto è gratuito|これは無料コンテンツ)/i;
      const hasFreeContent = [...order.querySelectorAll('h1,h2,h3,h4,h5,h6,p,span,div')].some(el => {
        if (!visible(el) || el.closest('button')) return false;
        const label = text(el);
        return label.length > 0 && label.length <= 120 && freeNoticePattern.test(label);
      });
      const addButtons = [...order.querySelectorAll('button')].filter(el => visible(el) &&
        !el.disabled && el.getAttribute('aria-disabled') !== 'true' && /^(添加到库|添加至游戏库|添加到游戏库|add to library|zur bibliothek hinzufügen)$/i.test(text(el)));
      verified = !nonZeroAmount && !paymentControls && matchesOffer && matchesTitle && hasFreeContent && addButtons.length === 1 &&
        addButtons[0] === submit && /[0-9]/.test(itemPriceText) && zero(itemPriceText) && totals.every(zero);
      evidence.order = { kind: 'free_checkout', matchesTitle, checkoutUrl: safeUrl.href,
        itemPriceText, hasFreeContent: hasFreeContent && addButtons.length === 1 && addButtons[0] === submit, totalText,
        ...(nonZeroAmount ? { hasNonZeroAmount: true } : {}),
        ...(paymentControls ? { hasPaymentControls: true } : {}),
        ...(url.pathname === '/checkout' ? { identity: identity || null } : {}) };
    }
    if (action === 'submit') {
      const host = location.hostname;
      if (location.protocol !== 'https:' || !(host === 'epicgames.com' || host.endsWith('.epicgames.com')) ||
          !verified) return { refused: true };
      submit.click();
      return { clicked: true };
    }
    break;
  }
  return evidence;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function inspect(tabId, frame, game, action = 'inspect') {
  if (!frame?.documentId) throw new Error('missing_document_id');
  const results = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [frame.documentId] }, func: pageAction, args: [action, game],
    // Poll the actual login/CTA state without waiting for document_idle or
    // unrelated media to finish loading. Mutations still recheck live evidence.
    injectImmediately: true,
  });
  const result = results[0];
  if (results.length !== 1 || result?.documentId !== frame.documentId || result.frameId !== frame.frameId) {
    throw new Error('document_mismatch');
  }
  return { ...result.result, documentId: result.documentId };
}

// Retry only inspections interrupted by a document being replaced. Get and
// Submit never use this retry path, because their effects may have happened.
const isNavigationReadError = error => /^(?:missing_document_id|document_changed|document_mismatch)$/.test(error?.message || '') ||
  /^(?:No document with id |No frame with id |Frame with ID .* was removed|The frame was removed)/i.test(error?.message || '');

async function stillFree(game) {
  const response = await fetch(PROMOTIONS_URL, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) return false;
  return selectWeeklyPcGames(await response.json()).some(current => current.url === game.url &&
    current.id === game.id && current.namespace === game.namespace);
}

async function localizedCheckoutGame(game, order) {
  const url = new URL(order.checkoutUrl);
  const locale = url.searchParams.get(url.pathname === '/checkout' ? 'locale' : 'lang');
  if (!locale || !/^[a-z]{2}(?:-[a-z]{2})?$/i.test(locale)) return null;
  const endpoint = new URL(PROMOTIONS_URL);
  endpoint.searchParams.set('locale', locale);
  const response = await fetch(endpoint.href, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) return null;
  // The translated name must come from the same currently free official offer,
  // never from the checkout DOM or a fuzzy title comparison.
  const localized = selectWeeklyPcGames(await response.json()).find(current =>
    current.url === game.url && current.id === game.id && current.namespace === game.namespace);
  return localized ? { ...game, title: localized.title } : null;
}

export async function claimGame(tabId, game, isCancelled = () => false, onProgress = async () => {}, resumeStage = null) {
  const attention = reason => ({ status: 'needs_attention', reason });
  const rememberProductIdentity = state => {
    let changed = false;
    const identity = state?.productIdentity;
    if (identity && /^[a-z0-9-]+$/i.test(identity.namespace || '') &&
        /^[a-z0-9-]+$/i.test(identity.offerId || '')) {
      game.checkoutNamespace = identity.namespace;
      game.checkoutOfferIds = [identity.offerId];
      changed = true;
    }
    const candidates = [
      ...(typeof state?.productTitle === 'string' ? [state.productTitle] : []),
      ...(Array.isArray(state?.productTitles) ? state.productTitles : []),
    ].map(value => String(value || '').trim().slice(0, 200)).filter(Boolean);
    if (candidates.length) {
      const existing = Array.isArray(game.productTitles) ? game.productTitles : [];
      const merged = [...new Set([...existing, ...candidates])].slice(0, 6);
      game.productTitle = game.productTitle || merged[0];
      game.productTitles = merged;
      changed = true;
    }
    return changed;
  };
  const check = () => { if (isCancelled()) throw new Error('cancelled'); };
  const progress = async (note, stage) => {
    check();
    if (await onProgress(note, stage) === false) throw new Error('cancelled');
    check();
  };
  let productDocumentId = null;
  const frameAt = async (frameId = 0) => {
    check();
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
    check();
    return frame ? { ...frame, frameId } : null;
  };
  const read = async (frameId = 0, action = 'inspect', expectedDocumentId = null, orderGame = game) => {
    check();
    const tab = await chrome.tabs.get(tabId);
    check();
    if (!/^https:\/\/(?:[a-z0-9-]+\.)*epicgames\.com\//i.test(tab.url || '')) throw new Error('untrusted_page');
    if (action !== 'inspect' && canonicalProductUrl(tab.url) !== game.url) return { refused: true };
    const frame = await frameAt(frameId);
    if (!frame?.documentId) throw new Error('missing_document_id');
    if (expectedDocumentId && frame.documentId !== expectedDocumentId) throw new Error('document_changed');
    if (!/^https:\/\/(?:[a-z0-9-]+\.)*epicgames\.com\//i.test(frame.url || '')) throw new Error('untrusted_page');
    if (action === 'get' || action === 'submit') {
      const root = frameId === 0 ? frame : await frameAt();
      if (root?.documentId !== productDocumentId || canonicalProductUrl(root?.url) !== game.url) return { refused: true };
    }
    check();
    const state = await inspect(tabId, frame, orderGame, action);
    check();
    return state;
  };
  const navigate = async () => {
    const previous = await frameAt();
    if (previous && !previous.documentId) throw new Error('missing_document_id');
    const oldDocumentId = previous?.documentId || productDocumentId;
    check();
    await chrome.tabs.update(tabId, { url: game.url });
    check();
    return oldDocumentId;
  };
  const waitPage = async ({ oldDocumentId = null, ownedOnly = false, expectedDocumentId = null } = {}) => {
    const deadline = Date.now() + 60000;
    let stable = null;
    let sawOwned = false;
    let loggedOut = false;
    let lastState = null;
    const dismissedGates = new Set();
    while (Date.now() < deadline) {
      check();
      let state = null;
      try {
        const tab = await chrome.tabs.get(tabId);
        check();
        if (/^https:\/\/(?:[a-z0-9-]+\.)*epicgames\.com\//i.test(tab.url || '')) {
          const frame = await frameAt();
          // tabs.update can resolve before navigation commits. Even an Owned
          // button at the exact same URL is stale until its document changes.
          if (frame?.documentId && frame.documentId !== oldDocumentId &&
              (!expectedDocumentId || frame.documentId === expectedDocumentId)) {
            state = await read(0, 'inspect', frame.documentId);
          }
        } else if (tab.url && tab.url !== 'about:blank') throw new Error('untrusted_page');
      } catch (error) {
        if (!isNavigationReadError(error)) throw error;
      }
      lastState = state;
      if (state?.challenge || state?.needsLogin) return state;
      if (state?.ageGate && state.loggedIn === 'true' && !dismissedGates.has(state.documentId)) {
        dismissedGates.add(state.documentId);
        try { await read(0, 'dismiss_gate', state.documentId); } catch (error) {
          if (!isNavigationReadError(error)) throw error;
        }
        stable = null;
        await delay(750);
        continue;
      }
      if (!state || canonicalProductUrl(state.url) !== game.url) {
        stable = null;
        loggedOut = false;
      } else if (state.loggedIn !== 'true') {
        // The navigation element initially says false while the existing
        // Windows session hydrates. Never click until it positively resolves.
        stable = null;
        loggedOut = state.loggedIn === 'false';
      } else {
        loggedOut = false;
        const owned = isOwnedCta(state.cta);
        if (owned) sawOwned = true;
        const usable = owned || (!ownedOnly && !sawOwned && state.ready && state.cta && !/^loading|加载/i.test(state.cta));
        const signature = owned ? 'owned' : JSON.stringify([state.cta, state.freeTexts]);
        if (!usable) stable = null;
        else if (stable?.documentId !== state.documentId || stable.signature !== signature) {
          stable = { documentId: state.documentId, signature, since: Date.now() };
        } else if (Date.now() - stable.since >= (owned ? 1500 : 3000)) {
          productDocumentId = state.documentId;
          return { ...state, ownedConfirmed: owned };
        }
      }
      await delay(750);
    }
    if (loggedOut) throw new Error('needs_login');
    const error = new Error('page_timeout');
    error.reason = !lastState || canonicalProductUrl(lastState.url) !== game.url
      ? '等待 60 秒后仍未读到当前商品页，已停止；请检查页面是否加载完成'
      : lastState.loggedIn !== 'true'
        ? '等待 60 秒后登录状态仍未就绪，已停止；请检查 Epic 登录状态'
        : sawOwned
          ? '已出现拥有状态，但未能持续确认；已停止且没有重复领取'
          : lastState.productIssue === 'ambiguous_product_button'
            ? '商品页出现多个主按钮，无法确认领取目标；已停止并保留页面'
          : !lastState.cta
            ? '等待 60 秒后仍未识别商品按钮；页面可能未加载完成或已改版，已停止并保留页面'
            : '等待 60 秒后商品按钮仍未稳定，已停止；请查看保留的页面';
    throw error;
  };
  const verify = async () => {
    await progress('正在重新打开商品页确认入库');
    const oldDocumentId = await navigate();
    try {
      const state = await waitPage({ oldDocumentId, ownedOnly: true });
      if (state.needsLogin) throw new Error('needs_login');
      return !state.challenge && state.ownedConfirmed === true;
    } catch (error) {
      if (error.message === 'page_timeout') return false;
      throw error;
    }
  };
  try {
    if (canonicalProductUrl(game.url) !== game.url) return attention('商品链接未通过校验');
    if (resumeStage !== null && !['product', 'checkout', 'submitted'].includes(resumeStage)) return attention('继续任务缺少有效阶段记录，请停止后重新运行');
    check();
    let state;
    if (resumeStage === 'checkout' || resumeStage === 'submitted') {
      const frame = await frameAt();
      if (!frame?.documentId || canonicalProductUrl(frame.url) !== game.url) return attention('保留的领取页已变化，请回到该游戏的商品页后继续，或停止后重新运行');
      productDocumentId = frame.documentId;
      await progress(resumeStage === 'submitted'
        ? '继续确认已提交订单的入库结果；不会再次获取或提交'
        : '继续检查保留的结账页；不会再次点击获取');
    } else {
      const oldDocumentId = await navigate();
      state = await waitPage({ oldDocumentId });
      if (state.challenge) return attention('浏览器遇到安全验证；自动领取已暂停，请在保留的标签页处理');
      if (state.needsLogin || state.loggedIn === 'false') return { status: 'needs_login', reason: '请在 Windows 浏览器登录 Epic 后重新运行' };
      if (canonicalProductUrl(state.url) !== game.url) return attention('商品页发生了未识别的跳转');
      if (state.ownedConfirmed) return { status: 'already_owned' };
      rememberProductIdentity(state);
      if (!isAllowedFreeCta(state.cta) || !state.freeTexts?.some(isZeroPriceText) || !await stillFree(game)) return attention('没有确认当前商品仍为零元，已停止');
      // Persist the next stage before the click. A lost acknowledgement must
      // never cause Continue to repeat a potentially completed mutation.
      await progress('商品已通过零元检查，正在打开结账', 'checkout');
      const clicked = await read(0, 'get', state.documentId);
      if (clicked.needsLogin) throw new Error('needs_login');
      if (clicked.owned) {
        const confirmed = await waitPage({ ownedOnly: true, expectedDocumentId: clicked.documentId });
        if (confirmed.needsLogin) throw new Error('needs_login');
        return confirmed.ownedConfirmed ? { status: 'already_owned' } : attention('已拥有状态尚未稳定，请在保留的标签页查看');
      }
      if (!clicked.clicked) return attention('领取按钮或免费价格发生变化，已停止');
      rememberProductIdentity(clicked);

      await progress('已点击获取，正在等待结账页；尚未提交订单');
    }
    let deadline = Date.now() + 60000;
    let submitted = resumeStage === 'submitted';
    let awaitingChallenge = false;
    while (Date.now() < deadline) {
      check();
      try { state = await read(); } catch (error) {
        if (!isNavigationReadError(error)) throw error;
        await delay(900);
        continue;
      }
      if (state.needsLogin) throw new Error('needs_login');
      if (!state.challenge && canonicalProductUrl(state.url) !== game.url) return attention('结账发生未识别跳转，请在标签页查看');
      if (!state.challenge) rememberProductIdentity(state);
      // Keep inspecting checkout frames after the one allowed submission.
      // A challenge may appear there after clicking Add to Library and
      // must be checked before any ownership reload erases the checkout.
      const checkouts = [];
      let checkoutChallenge = !!state.challenge;
      const frames = checkoutChallenge ? [] : await chrome.webNavigation.getAllFrames({ tabId });
      for (const frame of frames || []) {
        check();
        let url;
        try { url = new URL(frame.url); } catch { continue; }
        if (url.protocol !== 'https:' || !(url.hostname === 'epicgames.com' || url.hostname.endsWith('.epicgames.com'))) continue;
        let checkout;
        try { checkout = frame.frameId === 0 ? state : await read(frame.frameId); } catch (error) {
          if (!isNavigationReadError(error)) throw error;
          continue;
        }
        if (checkout.challenge) {
          checkoutChallenge = true;
          break;
        }
        if (checkout.needsLogin) throw new Error('needs_login');
        checkouts.push({ frame, checkout });
      }
      if (checkoutChallenge) {
        // hCaptcha can briefly show its frame while performing an automatic
        // check before or after submission, in either root or child document.
        // Keep the existing deadline and issue no clicks while it is visible.
        if (!awaitingChallenge) await progress(`${submitted ? '提交后' : '结账页'}正在等待安全验证结果；如页面要求，请手动完成验证，不要重复提交`);
        awaitingChallenge = true;
        await delay(900);
        continue;
      }
      if (awaitingChallenge) await progress(submitted
        ? '安全验证窗口已关闭，继续等待入库；不会重复提交'
        : '安全验证窗口已关闭，继续核验订单；尚未提交');
      awaitingChallenge = false;
      if (isOwnedCta(state.cta)) return await verify() ? { status: 'claimed' } : attention('领取后尚未确认入库');
      if (!submitted) {
        for (const entry of checkouts) {
          const { frame } = entry;
          let { checkout } = entry;
          if (!checkout.order) continue;
          let orderGame = game;
          if (checkout.order.kind === 'free_checkout' && checkout.order.matchesTitle === false &&
              isVerifiedZeroCheckout({ ...checkout.order, matchesTitle: true }, game)) {
            // Only the title may differ: validate the exact offer, URL and zero
            // amount before looking up its name in the checkout's language.
            try { orderGame = await localizedCheckoutGame(game, checkout.order); }
            catch { check(); return attention('无法从官方列表确认当前语言的商品名称，已停止'); }
            check();
            if (!orderGame) return attention('商品名称未匹配当前语言的官方周免记录，已停止');
            // Holiday Sale vault entries often keep an English title even in
            // localized freeGamesPromotions responses; fall back to the official
            // titles bound from this exact canonical product page (JSON-LD / og:title / h1).
            const normalizeTitle = value => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
            const pageTitles = [
              ...(typeof game.productTitle === 'string' ? [game.productTitle] : []),
              ...(Array.isArray(game.productTitles) ? game.productTitles : []),
            ].filter(title => normalizeTitle(title) && normalizeTitle(title) !== normalizeTitle(game.title));
            if (normalizeTitle(orderGame.title) === normalizeTitle(game.title) &&
                (game.checkoutNamespace || game.isHolidayVault) && pageTitles.length) {
              orderGame = { ...orderGame, title: pageTitles[0], allowedTitles: [...new Set(pageTitles)] };
            }
            try { checkout = await read(frame.frameId, 'inspect', checkout.documentId, orderGame); }
            catch (error) {
              if (!isNavigationReadError(error)) throw error;
              continue;
            }
            if (checkout.challenge) break; // Observe it again in the normal bounded wait loop.
          }
          const failure = checkoutFailureReason(checkout.order, orderGame);
          if (failure) return attention(`${failure}，已停止并保留结账页`);
          if (!await stillFree(game)) return attention('官方周免列表已无法确认该商品仍免费，未提交订单');
          await progress('订单已通过零元检查，正在提交', 'submitted');
          if (!(await read(frame.frameId, 'submit', checkout.documentId, orderGame)).clicked) return attention('提交前订单状态变化，已停止');
          submitted = true;
          // Slow checkout loading must not consume the post-submit window.
          deadline = Date.now() + 60000;
          await progress('已提交一次订单，最多等待 60 秒确认入库；不会重复提交');
          break;
        }
      }
      await delay(900);
    }
    if (!submitted && awaitingChallenge) return attention('结账页出现安全验证，等待 60 秒仍未完成，未提交订单；已保留原页面，完成验证后点“继续任务”');
    if (!submitted) return attention('点击获取后 60 秒内未找到可核验的结账页，未提交订单；已保留原页面，请检查是否有验证、弹窗或加载错误');
    if (awaitingChallenge) return attention('提交订单后出现安全验证，等待 60 秒仍未完成，已暂停并保留原页面；完成验证后点“继续任务”');
    return attention('提交一次订单后等待 60 秒仍未确认入库，已保留原页面且不会重复提交；处理后可点“继续任务”检查入库');
  } catch (error) {
    if (error.message === 'needs_login') return { status: 'needs_login', reason: '请在 Windows 浏览器登录 Epic 后重新运行' };
    if (error.message === 'page_timeout') return attention(error.reason || '页面状态未稳定，请在保留的标签页查看');
    return { status: 'failed', reason: error.message === 'cancelled' ? '本次任务已停止' : '页面未完成或状态无法核验；没有重复提交' };
  }
}
