
const fs = require('fs');
const path = require('path');

function default_soft_rule() {
    return true;
}

let active_soft_rule = default_soft_rule;
let active_rule_name = 'default-pass-through';

function soft_rules_section(config_file) {
    return (
        config_file?.SoftRules ??
        config_file?.softRules ??
        config_file?.MessageSoftRules ??
        config_file?.messageSoftRules
    );
}

function resolve_from_machine_dir(configured_path) {
    if (configured_path == undefined || configured_path === '') {
        return undefined;
    }
    if (path.isAbsolute(configured_path)) {
        return configured_path;
    }
    return path.resolve(__dirname, '..', configured_path);
}

function read_json_file(file_path) {
    if (file_path == undefined) {
        return {};
    }
    return JSON.parse(fs.readFileSync(file_path, 'utf8'));
}

function build_plugin_validator(plugin, plugin_config) {
    if (plugin != undefined && typeof plugin.createValidator === 'function') {
        return plugin.createValidator(plugin_config);
    }
    if (plugin != undefined && typeof plugin.validate === 'function') {
        return (data, message, options) => plugin.validate(data, message, plugin_config, options);
    }
    if (typeof plugin === 'function') {
        return (data, message, options) => plugin(data, message, plugin_config, options);
    }
    throw new Error('Soft-rule plugin must export a function, validate(), or createValidator()');
}

function configure_message_softRules(config_file) {
    const soft_rules = soft_rules_section(config_file);
    if (soft_rules == undefined || soft_rules.enabled === false) {
        active_soft_rule = default_soft_rule;
        active_rule_name = 'default-pass-through';
        return;
    }

    const plugin_path = resolve_from_machine_dir(
        soft_rules.pluginPath ??
        soft_rules.plugin ??
        soft_rules.implementation
    );

    if (plugin_path == undefined) {
        active_soft_rule = default_soft_rule;
        active_rule_name = 'default-pass-through';
        return;
    }

    try {
        const inline_config =
            soft_rules.config != undefined &&
            typeof soft_rules.config === 'object' &&
            Array.isArray(soft_rules.config) === false
                ? soft_rules.config
                : {};
        const config_path = resolve_from_machine_dir(
            soft_rules.configPath ??
            (typeof soft_rules.config === 'string' ? soft_rules.config : undefined)
        );
        const file_config = read_json_file(config_path);
        const plugin_config = Object.assign(
            {},
            file_config,
            inline_config,
            soft_rules.options ?? {},
            soft_rules.thresholds ?? {}
        );
        const plugin = require(plugin_path);
        active_soft_rule = build_plugin_validator(plugin, plugin_config);
        active_rule_name = plugin_path;
    } catch (error) {
        active_soft_rule = () => false;
        active_rule_name = plugin_path;
        console.error('[SOFT_RULES] unable to load configured soft-rule plugin:', error.message);
    }
}

function normalize_result(result) {
    if (typeof result === 'boolean') {
        return result;
    }
    if (result != undefined && typeof result === 'object') {
        if (typeof result.valid === 'boolean') {
            return result.valid;
        }
        if (typeof result.ok === 'boolean') {
            return result.ok;
        }
    }
    return false;
}

function rejection_reason(result) {
    if (result == undefined || typeof result !== 'object') {
        return undefined;
    }
    if (Array.isArray(result.reasons)) {
        return result.reasons.join('; ');
    }
    return result.reason;
}

function message_softRules(data, message, options = {}) {
    try {
        const result = active_soft_rule(data, message, options);
        const accepted = normalize_result(result);
        if (accepted !== true && process.env.SOFT_RULES_LOG_REJECTIONS === '1') {
            console.error('[SOFT_RULES] rejected by', active_rule_name + ':', rejection_reason(result) ?? 'no reason');
        }
        return accepted;
    } catch (error) {
        if (process.env.SOFT_RULES_LOG_REJECTIONS === '1') {
            console.error('[SOFT_RULES] rejected by', active_rule_name + ':', error.message);
        }
        return false;
    }
}

message_softRules.configure = configure_message_softRules;

module.exports = message_softRules;
