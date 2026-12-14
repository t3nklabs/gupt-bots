FROM node:lts-alpine

# Install system dependencies: ffmpeg powers the media converter bot
# (video→gif/mp4/webm, audio extract, image convert); curl/ca-certs for relays.
# The media bot writes temp inputs/outputs under /tmp — give the container
# enough tmpfs/disk for a 100MB input plus its conversion (see docker-compose).
RUN apk add --no-cache \
    ffmpeg \
    curl \
    ca-certificates

WORKDIR /app

# Copy dependency specifications and install production dependencies
COPY package*.json ./
RUN npm install --omit=dev

# Copy source code
COPY src/ ./src/

# Default environment variables
ENV NODE_ENV=production
ENV GUPT_RELAY="https://rabta.space"
ENV POLL_INTERVAL_MS=2500

CMD ["node", "src/index.js"]
