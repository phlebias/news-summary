FROM ghcr.io/puppeteer/puppeteer:latest

USER root
# Install dumb-init and chromium
RUN apt-get update && apt-get install -y dumb-init chromium

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
# We use --production to avoid dev dependencies if any
RUN npm ci --omit=dev

# Copy application source
COPY . .

# Create output directory and set permissions
RUN mkdir -p output && chown -R pptruser:pptruser output

# Switch back to non-root user
USER pptruser

# Command to run the application
# dumb-init handles PID 1 issues in containers
ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["node", "index.js"]
