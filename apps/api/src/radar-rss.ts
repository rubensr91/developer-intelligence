import { SAXParser } from 'sax';
import type { RadarItem } from './radar';
import {
  normalizePublishedAt,
  RadarSourceError,
  sanitizePlainText,
  sanitizePublicUrl,
} from './radar-metadata';
import type { RadarSourceDefinition } from './radar-sources';

type PartialItem = {
  title?: string;
  link?: string;
  publishedAt?: string;
  categories: string[];
};

type ActiveField = {
  name: 'title' | 'link' | 'pubDate' | 'category';
  depth: number;
  text: string;
};

const TITLE_MAX_LENGTH = 300;
const CATEGORY_MAX_LENGTH = 64;
const MAX_CATEGORIES = 20;

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function parseRssFeed(
  xml: string,
  definition: Pick<RadarSourceDefinition, 'source' | 'publicationHosts' | 'maxItems'>,
): RadarItem[] {
  if (typeof xml !== 'string' || !xml.trim()) {
    throw new RadarSourceError('invalid_feed');
  }
  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new RadarSourceError('invalid_feed');
  }

  const partialItems: PartialItem[] = [];
  const stack: string[] = [];
  let rootSeen = false;
  let rootCount = 0;
  let channelCount = 0;
  let currentItem: PartialItem | null = null;
  let itemDepth = -1;
  let activeField: ActiveField | null = null;
  let failure: string | null = null;
  let sawRootAtEnd = false;
  let closedRootAtEnd = false;

  const fail = (code: string) => {
    if (!failure) failure = code;
  };

  const appendFieldText = (text: string) => {
    if (activeField && stack.length >= activeField.depth) {
      activeField.text += text;
    }
  };

  const finishActiveField = () => {
    if (!activeField || !currentItem) {
      activeField = null;
      return;
    }
    const value = activeField.text;
    if (activeField.name === 'title') {
      currentItem.title = sanitizePlainText(value, TITLE_MAX_LENGTH);
    } else if (activeField.name === 'link') {
      currentItem.link = value.trim();
    } else if (activeField.name === 'pubDate') {
      currentItem.publishedAt = normalizePublishedAt(value) ?? undefined;
    } else {
      const category = sanitizePlainText(value, CATEGORY_MAX_LENGTH);
      if (
        category &&
        !currentItem.categories.includes(category) &&
        currentItem.categories.length < MAX_CATEGORIES
      ) {
        currentItem.categories.push(category);
      }
    }
    activeField = null;
  };

  const parser = new SAXParser(true, {
    trim: false,
    normalize: false,
    xmlns: false,
    position: false,
    strictEntities: true,
    maxBufferLength: 1024 * 1024,
    maxTagDepth: 64,
  });

  parser.onopentag = (tag) => {
    if (failure) return;
    const name = tag.name;
    if (stack.length === 0) {
      rootCount += 1;
      if (rootCount > 1 || name !== 'rss') {
        fail('invalid_feed');
        return;
      }
      rootSeen = true;
    }
    stack.push(name);
    if (name === 'channel' && stack.length === 2 && stack[0] === 'rss') {
      channelCount += 1;
    }
    if (
      name === 'item' &&
      stack.length === 3 &&
      stack[0] === 'rss' &&
      stack[1] === 'channel'
    ) {
      if (channelCount !== 1) {
        fail('invalid_feed');
        return;
      }
      currentItem = { categories: [] };
      itemDepth = stack.length;
      return;
    }
    if (
      currentItem &&
      itemDepth === 3 &&
      stack.length === itemDepth + 1 &&
      (name === 'title' || name === 'link' || name === 'pubDate' || name === 'category')
    ) {
      activeField = { name, depth: stack.length, text: '' };
    }
  };

  parser.ontext = (text) => {
    if (failure) return;
    if (stack.length === 0 && text.trim() !== '') {
      fail('invalid_feed');
      return;
    }
    appendFieldText(text);
  };

  parser.oncdata = (text) => {
    if (failure) return;
    appendFieldText(text);
  };

  parser.onclosetag = (name) => {
    if (failure) return;
    if (stack.length === 0 || stack[stack.length - 1] !== name) {
      fail('invalid_feed');
      return;
    }
    if (activeField && stack.length === activeField.depth) {
      finishActiveField();
    }
    stack.pop();
    if (name === 'item' && itemDepth !== -1 && stack.length === itemDepth - 1) {
      if (currentItem) partialItems.push(currentItem);
      currentItem = null;
      itemDepth = -1;
      activeField = null;
    }
  };

  parser.ondoctype = () => {
    fail('invalid_feed');
  };

  parser.onerror = () => {
    fail('invalid_feed');
  };

  parser.onend = () => {
    sawRootAtEnd = parser.sawRoot;
    closedRootAtEnd = parser.closedRoot;
    if (parser.error) fail('invalid_feed');
  };

  try {
    parser.write(xml).close();
  } catch {
    throw new RadarSourceError('invalid_feed');
  }

  if (
    failure ||
    !sawRootAtEnd ||
    !closedRootAtEnd ||
    !rootSeen ||
    rootCount !== 1 ||
    channelCount !== 1 ||
    stack.length !== 0
  ) {
    throw new RadarSourceError(failure ?? 'invalid_feed');
  }

  const items: RadarItem[] = [];
  for (const partial of partialItems) {
    if (!partial.title || !partial.link) continue;
    const url = sanitizePublicUrl(partial.link, definition.publicationHosts);
    if (!url) continue;
    if (!partial.publishedAt) continue;
    items.push({
      title: partial.title,
      url,
      publishedAt: partial.publishedAt,
      source: definition.source,
      categories: partial.categories,
    });
  }

  return items
    .sort(
      (a, b) =>
        Date.parse(b.publishedAt) - Date.parse(a.publishedAt) ||
        compareText(a.url, b.url) ||
        compareText(a.title, b.title),
    )
    .slice(0, definition.maxItems);
}
