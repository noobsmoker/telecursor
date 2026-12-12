const consentBox = document.getElementById('consent');
const serverInput = document.getElementById('serverUrl');
const status = document.getElementById('status');

chrome.storage.local.get(['telecursor_consent', 'settings']).then(({ telecursor_consent, settings }) => {
  consentBox.checked = telecursor_consent === 'granted';
  serverInput.value = (settings && settings.serverUrl) || '';
});

document.getElementById('save').addEventListener('click', async () => {
  if (consentBox.checked) {
    await chrome.storage.local.set({ telecursor_consent: 'granted' });
  } else {
    // Withdrawing consent also discards anything queued locally.
    const all = await chrome.storage.local.get(null);
    const queued = Object.keys(all).filter((k) => k.startsWith('session_'));
    await chrome.storage.local.remove(['telecursor_consent', ...queued]);
  }
  const url = serverInput.value.trim();
  if (url && !/^https:\/\/|^http:\/\/localhost[:/]/.test(url)) {
    status.textContent = 'Server must be https:// (or http://localhost for development).';
    status.style.color = '#b00020';
    return;
  }
  const { settings } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings: { ...(settings || {}), serverUrl: url || null } });
  status.style.color = '#0a7a2f';
  status.textContent = 'Saved.';
});
