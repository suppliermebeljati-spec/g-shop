name: Update Merchant Center Feed

on:
  workflow_dispatch:
  schedule:
    - cron: '0 */6 * * *'

permissions:
  contents: read
  pages: write
  id-token: write

jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'

      - name: Generate Merchant Center XML
        env:
          SITE_URL: "https://www.furnituresultan.com"
          FEED_SHIPPING_COUNTRY: "ID"
          FEED_SHIPPING_SERVICE: "Ekspedisi Truk Mebel Jepara"
          FEED_SHIPPING_PRICE_IDR: "0"      # Isi angka (misal "500000") jika ingin <g:shipping> muncul di XML
          FEED_MIN_HANDLING_TIME: "1"
          FEED_MAX_HANDLING_TIME: "14"
          FEED_MIN_TRANSIT_TIME: "2"
          FEED_MAX_TRANSIT_TIME: "7"
          FEED_RETURN_POLICY_LABEL: ""      # Opsional: samakan dengan label kebijakan retur di Merchant Center
        run: node scripts/build-feed.mjs

      - name: Setup Pages
        uses: actions/configure-pages@v5

      - name: Upload Pages artifact
        uses: actions/upload-pages-artifact@v3
        with:
          path: docs

      - name: Deploy to GitHub Pages
        uses: actions/deploy-pages@v4
