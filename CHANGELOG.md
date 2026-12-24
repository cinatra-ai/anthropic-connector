# Changelog

All notable changes to this connector are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.1.8
- Added: the connector states the price of `claude-opus-4` through `readPricing`: input, output and cached input per million tokens, and the batch multiplier. The numbers are those of core's own price table; a host that reads the statement uses it after a price a person entered and before its price list. A host that does not read it keeps its own prices.

## 0.1.7
- Added: the provider adapter states `attachmentInput`, the files a chat or agent attachment may hand to Anthropic as a provider file: for models whose id starts with `claude`, PDF, plain text, Markdown, CSV, JSON and image files up to 32 MB, with the label `anthropic_document` and a six-hour reuse of an uploaded file. It equals the rule the host applies today, so behaviour does not change; a host below SDK ABI 2.11.0 does not read it and keeps its own rule.

## 0.1.6
- Added: the `cinatra.llmProvider` block declares `skillDeliveryTransport: "provider_container"`, the transport this connector's skills reach the model through. It equals the mapping core applies today, so behaviour does not change. The declaration needs SDK ABI 2.10.0, so `sdkAbiRange` is now `^2.10.0`.

## 0.1.3
- Converted the connector to the schema-config surface: configuration renders from a declared config schema instead of a custom React page, configuring fully at runtime with no image rebuild.
- Declared the connector's supported Cinatra SDK ABI range.
- Removed the extension-rendered connection-status pill that duplicated the host's own status.
- Re-publishing restores the connector's registry metadata that a prior publisher bug had stripped, fixing installation.
