import { describe, expect, it } from 'vitest';
import { parseWikiTab, spaceSwitchUrl, urls, wikiUrl } from './nav';

const WORKSPACE = 'w1';
const TARGET = 'spaceB';
const OLD = 'spaceA';

describe('parseWikiTab / wikiUrl', () => {
  it('falls back to topics for missing or unknown tab values', () => {
    expect(parseWikiTab(null)).toBe('topics');
    expect(parseWikiTab('nope')).toBe('topics');
    expect(parseWikiTab('suggestions')).toBe('suggestions');
  });

  it('only keeps topicId on the topics tab', () => {
    expect(wikiUrl(TARGET, 'topics', 'topic1')).toBe(`/wiki/${TARGET}?tab=topics&topicId=topic1`);
    expect(wikiUrl(TARGET, 'inbox', 'topic1')).toBe(`/wiki/${TARGET}?tab=inbox`);
    expect(urls.wiki(TARGET, 'bad')).toBe(`/wiki/${TARGET}`);
  });
});

describe('spaceSwitchUrl', () => {
  it('keeps every valid wiki tab and drops detail-only params', () => {
    for (const tab of ['inbox', 'suggestions', 'topics', 'graph'] as const) {
      expect(spaceSwitchUrl(`/wiki/${OLD}`, `?tab=${tab}&topicId=t1&spaceId=${OLD}`, WORKSPACE, TARGET))
        .toBe(`/wiki/${TARGET}?tab=${tab}`);
    }
  });

  it('drops invalid or missing wiki tabs instead of writing them into the URL', () => {
    expect(spaceSwitchUrl(`/wiki/${OLD}`, '?tab=bogus&topicId=t1', WORKSPACE, TARGET)).toBe(`/wiki/${TARGET}`);
    expect(spaceSwitchUrl(`/wiki/${OLD}`, '?topicId=t1', WORKSPACE, TARGET)).toBe(`/wiki/${TARGET}`);
  });

  it('moves ask and graph routes to the target space without old object params', () => {
    expect(spaceSwitchUrl(`/ask/${OLD}`, `?topicId=t1&spaceId=${OLD}`, WORKSPACE, TARGET)).toBe(`/ask/${TARGET}`);
    expect(spaceSwitchUrl(`/map/${OLD}`, '?nodeId=n1&topicId=t1', WORKSPACE, TARGET)).toBe(`/map/${TARGET}`);
  });

  it('keeps only q on search and replaces the spaceId', () => {
    expect(spaceSwitchUrl('/search', '?q=hello%20world&spaceId=old&tab=graph', WORKSPACE, TARGET))
      .toBe(`/search?q=hello+world&spaceId=${TARGET}`);
    expect(spaceSwitchUrl('/search', '?spaceId=old&topicId=t1', WORKSPACE, TARGET))
      .toBe(`/search?spaceId=${TARGET}`);
  });

  it('returns the target space home for article bodies and unmappable KB routes', () => {
    expect(spaceSwitchUrl('/p/page1', '?topicId=t1', WORKSPACE, TARGET)).toBe(urls.spaceHome(WORKSPACE, TARGET));
    expect(spaceSwitchUrl(`/w/${WORKSPACE}/s/${OLD}`, '?q=x', WORKSPACE, TARGET)).toBe(urls.spaceHome(WORKSPACE, TARGET));
    expect(spaceSwitchUrl('/archive', '', WORKSPACE, TARGET)).toBe(urls.spaceHome(WORKSPACE, TARGET));
    expect(spaceSwitchUrl('/', '?topicId=t1', WORKSPACE, TARGET)).toBe(urls.spaceHome(WORKSPACE, TARGET));
    expect(spaceSwitchUrl('/p/page1', '', WORKSPACE, TARGET)).not.toBe(urls.page(TARGET));
    expect(spaceSwitchUrl('/p/page1', '', WORKSPACE, TARGET)).not.toContain(`/p/${TARGET}`);
  });

  it('recovers the workspace id from the current path when none is passed', () => {
    expect(spaceSwitchUrl(`/w/${WORKSPACE}/s/${OLD}`, '', undefined, TARGET)).toBe(urls.spaceHome(WORKSPACE, TARGET));
  });
});
