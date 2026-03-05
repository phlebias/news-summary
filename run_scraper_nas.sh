#!/bin/bash

# Define the project directory
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_DIR" || exit 1

# 1. Try to find Chrome (using the path we found earlier on your NAS)
if [ -f "/home/bill/.cache/puppeteer/chrome/linux-145.0.7632.76/chrome-linux64/chrome" ]; then
    export PUPPETEER_EXECUTABLE_PATH="/home/bill/.cache/puppeteer/chrome/linux-145.0.7632.76/chrome-linux64/chrome"
# 2. Fallback to system locations
elif which chromium-browser &> /dev/null; then
    export PUPPETEER_EXECUTABLE_PATH=$(which chromium-browser)
elif which google-chrome &> /dev/null; then
    export PUPPETEER_EXECUTABLE_PATH=$(which google-chrome)
fi

export HEADLESS=true
export TZ=Europe/London

echo "Starting Daily Telegraph Scraper at $(date)" | tee -a scraper.log

# Run the scraper (without --schedule, so it runs once and exits)
node index.js >> scraper.log 2>&1

echo "Finished Daily Telegraph Scraper at $(date)" | tee -a scraper.log
