const statusEl = document.getElementById('status');
const statusText = document.getElementById('status-text');
const toggleBtn = document.getElementById('toggle-btn');
const portInput = document.getElementById('port');

function updateUI(connected, currentPort) {
  if (connected) {
    statusEl.className = 'status connected';
    statusText.textContent = `Connected on port ${currentPort}`;
    toggleBtn.textContent = 'Disconnect';
    toggleBtn.className = 'disconnect';
    portInput.disabled = true;
  } else {
    statusEl.className = 'status disconnected';
    statusText.textContent = 'Disconnected';
    toggleBtn.textContent = 'Connect';
    toggleBtn.className = 'connect';
    portInput.disabled = false;
  }
}

// Get current status
chrome.runtime.sendMessage({ action: 'status' }, (response) => {
  if (response) {
    updateUI(response.connected, response.port);
    portInput.value = response.port;
  }
});

toggleBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'status' }, (response) => {
    if (response && response.connected) {
      chrome.runtime.sendMessage({ action: 'disconnect' }, () => {
        updateUI(false, portInput.value);
      });
    } else {
      const port = parseInt(portInput.value, 10) || 9225;
      chrome.runtime.sendMessage({ action: 'connect', port }, () => {
        // Check status after a short delay to allow connection
        setTimeout(() => {
          chrome.runtime.sendMessage({ action: 'status' }, (res) => {
            if (res) {
              updateUI(res.connected, res.port);
            }
          });
        }, 500);
      });
    }
  });
});
