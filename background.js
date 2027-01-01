import { scoreAndSortResults } from './scoring.js';

// ======================================
// *** NOTES ***
// ======================================
// cycling not enabled by default in preview mode
// only enabled after user selects a site in preview.html
// preview.html needs to send a message back to background.js
// ======================================

// Define the rules that will add the `la=1` parameter to searches in automatic mode
const AUTO_MODE_RULES = [
  {
    id: 1,
    priority: 1,
    action: {
      type: "redirect",
      redirect: {
        regexSubstitution: "https://www.google.com/search\\1&la=1"
      }
    },
    condition: {
      // Only match if query string exists AND no 'la=' already
      regexFilter: "^https://www\\.google\\.com/search(\\?[^#]*)(?<![?&]la=1)(?=$|#)",
      resourceTypes: ["main_frame"]
    }
  },
  {
    id: 2,
    priority: 1,
    action: {
      type: "redirect",
      redirect: {
        regexSubstitution: "https://duckduckgo.com/\\1&la=1"
      }
    },
    condition: {
      regexFilter: "^https://duckduckgo\\.com/(\\?[^#]*)(?<![?&]la=1)(?=$|#)",
      resourceTypes: ["main_frame"]
    }
  },
  {
    id: 3,
    priority: 1,
    action: {
      type: "redirect",
      redirect: {
        regexSubstitution: "https://www.startpage.com/sp/search\\1&la=1"
      }
    },
    condition: {
      regexFilter: "^https://www\\.startpage\\.com/sp/search(\\?[^#]*)(?<![?&]la=1)(?=$|#)",
      resourceTypes: ["main_frame"]
    }
  }
];



// ======================================
// *** SEARCH ENGINE CONFIG stuff here ***
// ======================================
const SEARCH_ENGINES = {
  duckduckgo: {
    url: (query) => {
      const base = `https://duckduckgo.com/?q=${encodeURIComponent(query)}`;
      return base + '&la=1';
    },
    name: 'DuckDuckGo'
  },
  google: {
    url: (query) => {
      const base = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
      return base + '&la=1';
    },
    name: 'Google'
  },
  startpage: {
    url: (query) => {
      const base = `https://www.startpage.com/sp/search?q=${encodeURIComponent(query)}`;
      return base + '&la=1';
    },
    name: 'Startpage'
  }
};



// ======================================
// Per-tab results for cycling, kept in storage.session
// so they survive the background script being suspended
// ======================================
const stateKey = (tabId) => `tab:${tabId}`;

async function getTabState(tabId) {
  const key = stateKey(tabId);
  return (await chrome.storage.session.get(key))[key];
}

function setTabState(tabId, results, index) {
  return chrome.storage.session.set({ [stateKey(tabId)]: { results, index } });
}

// tabs with a lookup in progress, prevents running twice
const pendingTabs = new Set();


// ======================================
// *** USER PREFERENCES/SETTINGS ***
// ======================================
// Get user's preferences first
// before doing anything crazy
// =============================================
async function getUserSettings() {
  const settings = await chrome.storage.sync.get([
    'searchEngine', 
    'previewMode', 
    'previewCount'
  ]);
  
  return {
    selectedEngine: settings.searchEngine || 'google',
    previewMode: settings.previewMode || false,
    previewCount: settings.previewCount || 4
  };
}


// This function checks the setting and enables/disables the rules.
async function updateAutoModeRules() {
  // Get the current setting, defaulting to `true` (manual mode).
  const { useOmniboxKeyword } = await chrome.storage.sync.get({ useOmniboxKeyword: true });

  // When the switch is OFF (`useOmniboxKeyword` is false), we are in Automatic Mode.
  if (!useOmniboxKeyword) {
    console.log('Lookahead: Automatic mode enabled. Adding redirect rules.');
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [1, 2, 3], // First remove any existing rules to be safe.
      addRules: AUTO_MODE_RULES
    });
  } else {
    // When the switch is ON (`useOmniboxKeyword` is true), we are in Manual Mode.
    console.log('Lookahead: Manual mode enabled. Removing redirect rules.');
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [1, 2, 3]
    });
  }
}

// Run the function when the extension is first installed or updated.
chrome.runtime.onInstalled.addListener(() => {
  updateAutoModeRules();
});

// Run the function whenever the user changes the setting in the popup.
chrome.storage.onChanged.addListener((changes) => {
  if (changes.useOmniboxKeyword) {
    updateAutoModeRules();
  }
});



// ======================================
// *** CREATE A NEW TAB OR UPDATE ***
//      *** THE CURRENT TAB? ***
// ======================================
/**
 * if we are on an empty tab then delete and return new tab
 * but if we are on a used tab(like in zen) then create new
 * @param {string} url - The URL to navigate to.
 * returns either the created or updated tab.
 */
async function getOrCreateSearchTab(url, options = { active: true }) {
  const [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  // update the current tab only if it's a blank "new tab" page and an active tab is requested.
  if (currentTab?.url === 'about:newtab' && options.active !== false) {
    await chrome.tabs.remove(currentTab.id); // remove the empty current tab
    return chrome.tabs.create({ url, ...options }); // create a new tab with the URL
  } else { // otherwise, create a new tab
    return chrome.tabs.create({ url, ...options });
  }
}



// ======================================
// *** PREVIEW MODE HANDLER ***
// ======================================
async function handlePreviewModeFromTab(tabId, query, engine, previewCount) {
  try {
    const response = await sendMessageWithRetry(tabId, { action: "findBestResult", query, engine });
    if (response?.skip) return;
    if (!response?.results?.length) {
      hideOverlay(tabId);
      return;
    }

    const queryWords = query.toLowerCase().split(/\s+/).filter(Boolean);
    const scoredResults = scoreAndSortResults(response.results, queryWords);

    const previewUrl = chrome.runtime.getURL(
      `preview.html?q=${encodeURIComponent(query)}&engine=${engine}&count=${previewCount}`
    );

    // Use getOrCreateSearchTab to handle tab creation/replacement logic
    const previewTab = await getOrCreateSearchTab(previewUrl, { active: true });

    const listener = (pTabId, changeInfo) => {
      if (pTabId === previewTab.id && changeInfo.status === "complete") {
        chrome.tabs.sendMessage(previewTab.id, { action: "displayResults", results: scoredResults });
        chrome.tabs.onUpdated.removeListener(listener);
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.remove(tabId);
  } catch (err) {
    console.error("Error in handlePreviewModeFromTab:", err);
    hideOverlay(tabId);
  }
}


// this version is for MANUAL (omnibox) mode searches
async function handlePreviewModeManual(query, engine, previewCount) {
  const searchUrl = SEARCH_ENGINES[engine].url(query);

  // Use getOrCreateSearchTab to handle tab creation/replacement logic
  const newTab = await getOrCreateSearchTab(searchUrl, { active: true });
  const targetTabId = newTab.id;

  const listener = async (updatedTabId, changeInfo) => {
    if (updatedTabId === targetTabId && changeInfo.status === "complete") {
      chrome.tabs.onUpdated.removeListener(listener);

      // preview mode logic
      handlePreviewModeFromTab(targetTabId, query, engine, previewCount);
    }
  };
  chrome.tabs.onUpdated.addListener(listener);
}




// ======================================
// *** INSTANT MODE HANDLER MANUAL ***
// ======================================
/**
 * This function is called when the user manually types "la" in the omnibox.
 * It opens a new tab with the search query and waits for the page to load.
 * Once the page is loaded, it sends a message to the content script to find the best result.
 * If a result is found, it updates the current tab with the result's URL.
 */
async function handleInstantModeManual(query, selectedEngine) {
  const searchUrl = SEARCH_ENGINES[selectedEngine].url(query);

  // open a new tab with the search query
  const tab = await getOrCreateSearchTab(searchUrl, { active: true });
  const tabId = tab.id;

  const tabUpdateListener = async (updatedTabId, changeInfo, updatedTab) => {
    if (updatedTabId !== tabId || changeInfo.status !== "complete") return;

    chrome.tabs.onUpdated.removeListener(tabUpdateListener);

    await goToBestResult(tabId, query, selectedEngine);
  };

  chrome.tabs.onUpdated.addListener(tabUpdateListener);
}





async function sendMessageWithRetry(tabId, message, retries = 10, delay = 250) {
  for (let i = 0; i < retries; i++) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, message);
      // an empty list may just mean the page hasn't rendered yet
      if (response?.skip || response?.results?.length) return response;
    } catch (e) {
      if (!e.message.includes("Receiving end does not exist")) console.error(e);
    }
    await new Promise(r => setTimeout(r, delay));
  }
  console.warn(`No results from tab ${tabId} after ${retries} tries`);
  return null;
}

function hideOverlay(tabId) {
  chrome.tabs.sendMessage(tabId, { action: "hideOverlay" }).catch(() => {});
}

// score the results on a search tab and redirect it to the best one
async function goToBestResult(tabId, query, engine) {
  try {
    const response = await sendMessageWithRetry(tabId, { action: "findBestResult", engine, query });
    if (response?.skip) return;
    if (!response?.results?.length) {
      hideOverlay(tabId);
      return;
    }

    const queryWords = query.toLowerCase().split(/\s+/).filter(Boolean);
    const scored = scoreAndSortResults(response.results, queryWords);

    const claim = await chrome.tabs.sendMessage(tabId, { action: "claimRedirect" });
    if (!claim?.ok) return;

    await setTabState(tabId, scored, 0);
    await chrome.tabs.update(tabId, { url: scored[0].url });
  } catch (error) {
    console.error("Lookahead redirect failed:", error);
    hideOverlay(tabId);
  }
}



// =================================================================
// *** GLOBAL LISTENER FOR ANY TAB CHANGES ***
// ***     AUTOMATIC MODE ONLY!!!!         ***
// =================================================================
// This listener exists for one purpose only:
// to be able to execute searches that do not have
// the 'la' prefix in the URL (aka automatic mode)
// =================================================================
// Notices you’ve opened a search page.
// Waits for the page to fully load.
// Checks if it’s one of your searches (la tag).
// Prevents duplicates (so it doesn’t run twice).
// Decides whether to show a preview or go straight to the best result.
// If "instant mode" is on, it finds the best result and redirects the tab to that page — all automatically.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  // only continue when tab fully loaded, it has a url, and you're on it
  if (changeInfo.status !== "complete" || !tab.url || !tab.active) return;

  // only continue if URL has the keyword "la" in it
  const url = new URL(tab.url);
  if (!url.searchParams.has("la")) return;

  const { useOmniboxKeyword } = await chrome.storage.sync.get({ useOmniboxKeyword: true });
  if (useOmniboxKeyword) return; // manual mode: this listener does nothing

  if (pendingTabs.has(tabId)) return;
  pendingTabs.add(tabId);

  try {
    const { previewMode, previewCount } = await getUserSettings();
    const engine = Object.keys(SEARCH_ENGINES).find(k => url.hostname.includes(k)) || "google";
    const query = url.searchParams.get("q") || "";

    if (previewMode) {
      await handlePreviewModeFromTab(tabId, query, engine, previewCount);
    } else {
      await goToBestResult(tabId, query, engine);
    }
  } finally {
    pendingTabs.delete(tabId);
  }
});



// ======================================
// *** OMNIBOX INPUT HANDLER (main) ***
// ======================================
// Listens for user input in the address 
// bar and triggers a DuckDuckGo search.
// On page load completion, sends a message
// to content.js to run the scoring algorithm
// and redirects the tab if all good.
// ======================================
chrome.omnibox.onInputEntered.addListener(async (text) => {
  const { useOmniboxKeyword } = await chrome.storage.sync.get({ useOmniboxKeyword: true });
  if (!useOmniboxKeyword) {
    return; // do nothing since we are in automatic mode
  }
  
  const { selectedEngine, previewMode, previewCount } = await getUserSettings();
  if (previewMode) {
    handlePreviewModeManual(text, selectedEngine, previewCount);
  } else {
    handleInstantModeManual(text, selectedEngine);
  }
});



// ======================================
// *** HANDLE KEYBOARD SHORTCUTS *** 
// ======================================
// Listens for registered hotkeys (e.g., 
// next/previous result) and navigates 
// through the stored search results.
// Skips execution if no results are available
// or if the target tab has been closed.
// ======================================
chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  const state = await getTabState(tab.id);
  if (!state?.results.length) return;

  const { results } = state;
  let { index } = state;

  if (command === 'show-mini-popup') {
    chrome.tabs.sendMessage(tab.id, { action: 'showMiniPopup', results, currentIndex: index })
      .catch(console.error);
    return;
  }

  if (command === 'next-result') {
    index = (index + 1) % results.length;
  } else if (command === 'previous-result') {
    index = (index - 1 + results.length) % results.length;
  } else {
    return;
  }

  await setTabState(tab.id, results, index);
  await chrome.tabs.update(tab.id, { url: results[index].url });
});



// ===========================================
// *** PREVIEW.JS LISTENER ***  
// ===========================================
// listens for a tab to picked in preview.JS
// preview.js will send which tab was picked
// back to us and the index of the tab so that
// tab cycling can be enabled by updating the variables
chrome.runtime.onMessage.addListener((request, sender) => {
  if (request.action === 'previewResultSelected') {
    const { results, selectedIndex } = request;
    const tabId = sender.tab.id; // the preview tab

    // save state for cycling, then navigate to the chosen URL
    setTabState(tabId, results, selectedIndex)
      .then(() => chrome.tabs.update(tabId, { url: results[selectedIndex].url }));
  }
});



// ===========================================
// *** CLEANUP: Reset state when tab is closed ***  
// ===========================================
chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(stateKey(tabId));
});
