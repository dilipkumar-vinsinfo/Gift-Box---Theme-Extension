# Gift Box Builder: Zoho Commerce theme extension

The customer picks N items (2–10) from a collection. **BUY NOW** adds **one** wrapper (service) product to the cart, writes the picks into its two custom fields and opens checkout. After the order, the Deluge function `stockdeductionordercreated.dg` reads those fields and reduces the stock of each picked variant.

## Files

| File | What it is |
|---|---|
| `blocks/giftBox.liquid` | Markup, settings schema and presets. Reads the settings and passes them to the script as `data-*` attributes on `[data-gbb]`. No logic. |
| `assets/gift_box.css` | All styles. Colours, column count and spacing come in as CSS variables (`--gbb-*`). |
| `assets/gift_box.js` | All behaviour (see "Script layout" below). |
| `assets/images/vinsinfo-logo.png` | Logo in the "Developed By Vinsinfo" credit. |
| `giftBoxHeaderCode.html` | **Not part of the zip.** Pasted once into *Settings > Header code*. Hides the box custom fields on product pages, and the ID field in the cart and checkout. A block only runs on the page it is placed on, so this cannot live in the block. |
| `stockdeductionordercreated.dg` | Deluge function on the "order created" workflow. Reads "Product Details Data". |

## Store setup the block needs

1. A **collection** holding the products to pick from. Its URL name goes in the block setting.
2. A **service product** (the wrapper, for example "Ultimate Box") in the `all-products` collection. Its exact name goes in the block setting.
3. Two **custom fields** on the wrapper. Both are required, and both must be set to *Show in Online Store > Collect information from customer*:
   - `Product Details` (API name `cf__in_mwg9qdz_product_details`): readable text, for example `Shoe x 2 | Cap x 1`.
   - `Product Details Data` (API name `cf__in_mwg9qdz_product_details_data`): `variantId:qty, variantId:qty`. **The Deluge function parses this format, so do not change it.**

If any of these is missing or wrong, the shop shows "not available right now". The theme editor also shows a "Store setup:" line that says exactly what to fix. The block never treats a setup it could not verify as valid.

## Build and upload

The zip must list `blocks` **before** `assets`. Otherwise Zoho rejects it as an APK.

```powershell
Remove-Item blocks.zip -ErrorAction SilentlyContinue; C:\Windows\System32\tar.exe -a -c -f blocks.zip blocks assets
```

- **Every time you change a CSS or JS file, bump `gbb_version`** at the top of `giftBox.liquid`. Zoho caches asset files for weeks.
- New settings do not reach blocks that already exist: delete the block and add it again.

## Script layout (`assets/gift_box.js`)

The parts appear in this order, and each does one thing:

1. **Constants and helpers.** Limits, field API names, small helpers, and `parseJson`. `parseJson` quotes 16+ digit numbers before parsing, because Zoho IDs are 19 digits and would otherwise lose precision.
2. **`ERRORS` table and `GiftBoxError`.** The only place error text lives.
3. **Requests.** `getJson` (with a timeout), `loadCollection` (all pages; a failed page is retried once, then the load fails, so nothing is skipped silently), and `cartJson`.
4. **Product data.** `toCards` makes one card per variant.
5. **`readConfig` / `applyColours`.** Turn the `data-*` attributes into a config object.
6. **`createStore`.** State (`loading` / `ready` / `error`), the cards, the selection and the page. No DOM.
7. **`createView`.** All DOM work: the loading state (spinner, skeletons, a slow message after 6 s), the error state, cards, the pager, slider arrows, the toast and the dialog.
8. **`readFields` / `loadWrapper` / `loadSetup`.** Find the wrapper and verify both custom fields.
9. **`createCheckout`.** Builds the field values, removes an earlier box from the cart, and adds the wrapper. It handles both storefront engines.
10. **`init` / `boot`.** Wire it all together with one delegated click handler (`data-act`). In the theme editor, a MutationObserver re-runs boot whenever the editor replaces the block HTML.

## Errors

| Code | When | Shopper can retry? |
|---|---|---|
| `NOT_CONFIGURED` | Collection or wrapper name setting is empty | no |
| `COLLECTION_NOT_FOUND` | Collection URL name returns 404 | no |
| `COLLECTION_FAILED` | Network error, timeout or non-JSON reply while reading products | yes |
| `COLLECTION_EMPTY` | Nothing pickable in the collection | no |
| `WRAPPER_FAILED` | `all-products` could not be read | yes |
| `WRAPPER_NOT_FOUND` | No product with the wrapper name | no |
| `WRAPPER_DETAIL_FAILED` | Wrapper product JSON could not be read, so its fields are **unverified** | yes |
| `FIELD_MISSING` | A required custom field is not on the wrapper | no |
| `FIELD_NOT_EDITABLE` | A custom field doesn't accept customer input | no |
| `SELECTION_INVALID` / `DATA_TOO_LONG` | Selection changed, or the values exceed 255 characters | no |
| `CART_NETWORK` | The add-to-cart request failed | yes |
| `CART_INVALID_RESPONSE` | The add-to-cart reply was empty or not JSON | yes |
| `CART_FIELD_REJECTED` | Zoho code 2003: a field rejected store input | no |
| `CART_REJECTED` | Any other non-zero code (Zoho's message is shown) | yes |

Load errors replace the product grid, with a **Try again** button when the error can be retried. Checkout errors open a dialog. To add a case, add a row to `ERRORS` and `throw new GiftBoxError("CODE", detail)`.

## Storefront endpoints used

These need no admin token:

- `GET /collections/<handle>?format=json&page=N&per_page=100`: the products, and the wrapper from `all-products`.
- `GET /products/<url>?format=json`: the wrapper's `custom_fields` (id, label, `edit_on_store`).
- `GET /storefront/api/v1/cart` and `DELETE /cart/change?variant_id=`: remove an earlier box.
- New engine (`window.zcAdapter`): `POST /addtocart` with FormData `product_id`, `variant_id`, `quantity`, and `custom_fields` (JSON `[{customfield_id,label,data_type,value}]`). Success is `code` 0.
- Old engine (`window.$X`): `POST /store-user/api/v1/cart/addToCart` with a Buy Now cart. Codes -1, 1002 and 253916 are retried.

## Adding a setting

1. Add it to `settings` **and** `presets[0].settings` in the schema. Use `select` rather than `checkbox`: a checkbox that defaults to on can't be turned off. A select default is an object, `{"display_name":"..","value":".."}`.
2. Read it at the top of the liquid file in the same way as the others (`.value | default: raw`, treating a value with `{` as unset). Pass it on as a `data-*` attribute, a CSS variable or a `gbb--` modifier class.
3. Read the `data-*` attribute in `readConfig`.
4. Bump `gbb_version`.

## Checks before release

- `node -e "new Function(require('fs').readFileSync('assets/gift_box.js','utf8'))"` finds syntax errors.
- The schema JSON must parse. Every `block.settings.X` used must exist in the schema, and every `data-el` used by the script must exist in the markup.
- Test grid and slider, page changes (picks are kept across pages), mobile at 375 px, BUY NOW, and the error states: wrong collection, wrong wrapper name, a field not editable, and offline.
