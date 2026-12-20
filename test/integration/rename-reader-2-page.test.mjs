import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { renamesUnderReaders, timeout, title } from './rename-reader.mjs';

const chrome = await launch();
after(() => chrome.close());

test(title(2), { timeout }, (t) => renamesUnderReaders(chrome, t));
