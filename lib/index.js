"use strict";

const setup = require("./java-setup");
const { checkJava, inspectDraft } = require("./java-check");
const { javaDoctor } = require("./java-doctor");
const { validate } = require("./scan/validate");
const { stagedAdvice } = require("./java-advice");
const git = require("./git-policy");

module.exports = {
  ...setup,
  javaDoctor,
  checkJava,
  inspectDraft,
  stagedAdvice,
  validate,
  git,
};
