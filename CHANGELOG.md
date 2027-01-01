# Changelog

All notable changes to this connector are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased
- Fixed: a stop ends the answer while it streams. A tool that Anthropic runs through MCP, and whose arguments were complete before the stop, is finished and reported first, also when its result comes only in the next step. Nothing else of the answer follows.
- Fixed: an Anthropic disconnect that fails says what is stored now, also when the key's deletion cannot be confirmed.
- Added: the connector takes the host's tool `web_fetch`, which opens a web page at a given address, and states so with `webFetch`. It is sent as Anthropic's own `web_fetch` tool. `web_search` stays as it was.
- Fixed: a stream reports tools run by Anthropic through MCP, with their server label and full result, when the result arrives.
- Changed: For calls and batches, the connector moves limits Anthropic refuses into descriptions, moving whole rules or relaxing `oneOf` where needed to keep every valid answer. If the schema uses unsupported references, identifiers, anchors or unevaluated keywords, exceeds 64 levels or 10,000 schema visits, or cannot be read, the connector sends it unchanged and Anthropic reports its own error if it refuses the schema.
- Changed: a connection without a chosen model uses the newest model of the Opus line in Anthropic's own model list (no preview or dated variant), also in development mode. Each process reads the list with its first call and then once a day, and stores nothing. When the list cannot be read or holds no such model, the last answer for the same key in this process stays, and without one the declared default, now `claude-opus-5-6`. A saved model stays a choice.
- Changed: a call is sent with the effort its caller names, else `medium`. A model that takes no effort gets none.
- Changed: a caller's output limit means the answer. A model that thinks (version 5 and later) gets 16,000 tokens more for the thinking, up to its own maximum of 128,000. An answer with a limit above 21,333 tokens is streamed and collected, because the SDK refuses it otherwise.
- Changed: the connector reads its API key only from the saved Nango connection. It now saves its own request logging setting.
- Changed: an answer that did not end by itself is reported in a plain call, a file input and a stream: `status` and `incompleteReason` carry the provider's stop reason, and a stream ends with an error. That includes a paused turn that the last step did not finish; a stream now also resumes a paused turn when no native MCP server is used.
- Changed: a batch request to a model from version 4.7 on carries no temperature, because such a model refuses it.
- Fixed: an answer in a JSON format is read from the last text block in a file input and a plain call. An answer that does not fit its schema has no text.
- Fixed: a plain call with native MCP servers or provider-side skills sends the output schema of its caller. It was left out without a word.
- Fixed: a plain call for an answer in a JSON format whose last allowed step ends with a tool call or a paused turn has no text and is reported as incomplete. The remark before a tool call was given back as the finished answer.
- Fixed: a row of a batch whose answer does not fit the output schema of its request has no text; its stop reason says why.
- Fixed: a batch with two requests of the same id is refused before anything is sent.
- Fixed: a row of a batch request with an output schema gives the last text block; it gave all text blocks as one text. The id sent for such a request is `cj1-`, a checksum of the caller's id, a hyphen and that id, and its row gives back the id of the caller. So such a request takes an id of at most 51 characters, and a request without a schema cannot have an id that is itself such a marked one. A batch request with an empty id is refused before anything is sent. A batch that an earlier version sent and that is still open is read without this rule for its schema rows, and an id in it that already has the marked form is read as a new one.
- Fixed: a file input without an output schema gives all text blocks of the answer, as a plain call does; it gave the first one only.
- Fixed: a model the provider no longer offers is an error with status 404 also when native MCP is used, without a second try.
- Fixed: the probe of provider-side skills uses the same model as the calls, and its time limit covers the read of the model list.
- Added: the select of the default model on the setup page offers the models the key's own list names, without previews and models on their way out, and "Latest" with the model it stands for. A chosen model comes first. "Latest" ends a choice.
- Changed: a save that does not change the model leaves the choice as it is. A new model must stand in the key's own list, else the page says why it was not changed. Before, a model outside a fixed list was ignored without a word.
- Fixed: a model list that holds a blank name counts as unreadable.
- Fixed: every error that leaves the adapter is free of the key, also one at the end of a stream or in the rows of a batch, and also when the key was saved with blanks around it. A stream whose end fails reports that to its caller.
- Added: the manifest states that the saved connection serves the whole installation (`installationWideConnectionKeys`).

## 0.1.8
- Added: the connector states through `readPricing` that asynchronous batch work of each model it offers costs half the synchronous rate. It states no text price: a host keeps taking that from a price a person entered or from its price list. A host that does not read the statement keeps its own batch rate.

## 0.1.7
- Added: the provider adapter states `attachmentInput`, the files a chat or agent attachment may hand to Anthropic as a provider file: for models whose id starts with `claude`, PDF, plain text, Markdown, CSV, JSON and image files up to 32 MB, with the label `anthropic_document` and a six-hour reuse of an uploaded file. It equals the rule the host applies today, so behaviour does not change; a host below SDK ABI 2.11.0 does not read it and keeps its own rule.

## 0.1.6
- Added: the `cinatra.llmProvider` block declares `skillDeliveryTransport: "provider_container"`, the transport this connector's skills reach the model through. It equals the mapping core applies today, so behaviour does not change. The declaration needs SDK ABI 2.10.0, so `sdkAbiRange` is now `^2.10.0`.

## 0.1.3
- Converted the connector to the schema-config surface: configuration renders from a declared config schema instead of a custom React page, configuring fully at runtime with no image rebuild.
- Declared the connector's supported Cinatra SDK ABI range.
- Removed the extension-rendered connection-status pill that duplicated the host's own status.
- Re-publishing restores the connector's registry metadata that a prior publisher bug had stripped, fixing installation.
