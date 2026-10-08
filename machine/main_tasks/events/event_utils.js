const { normalizeLocalPayload } = require('../../payload_codec');

function create_end_flow_logger(scope) {
  return (...args) => {
    // console.log(new Date().toISOString(), '[END_FLOW][' + scope + ']', ...args);
  };
}

function unwrap_qkd_message(qkdSecurity, data, remoteId, label) {
  if (qkdSecurity == undefined) {
    return data;
  }
  try {
    return qkdSecurity.unwrapMessage(data, remoteId);
  } catch (error) {
    console.error('qkd ' + label + ' unwrap error:', error.message);
    return undefined;
  }
}

function wrap_qkd_message(qkdSecurity, remoteId, data) {
  return qkdSecurity != undefined ? qkdSecurity.wrapMessage(remoteId, data) : data;
}

function extract_transaction(data, options = {}) {
  if (data != undefined && typeof data === 'object' && data.transaction != undefined) {
    return typeof data.transaction === 'string' ? JSON.parse(data.transaction) : data.transaction;
  }
  if (data != undefined && typeof data === 'object') {
    return data;
  }
  if (typeof data === 'string') {
    const parsed = JSON.parse(data);
    if (parsed != undefined && typeof parsed === 'object' && parsed.transaction != undefined) {
      return typeof parsed.transaction === 'string' ? JSON.parse(parsed.transaction) : parsed.transaction;
    }
    if (parsed != undefined && typeof parsed === 'object') {
      return parsed;
    }
  }
  if (options.throwOnFailure === true) {
    throw new Error('Unable to parse transaction message');
  }
  return data;
}

function parse_wire_message(data) {
  return typeof data === 'string' ? JSON.parse(data) : data;
}

function extract_wire_data_source(data) {
  if (data != undefined && typeof data === 'object' && typeof data.DataSource === 'string' && data.DataSource.length > 0) {
    return data.DataSource;
  }
  if (typeof data === 'string') {
    try {
      const parsed = JSON.parse(data);
      if (parsed != undefined && typeof parsed === 'object' && typeof parsed.DataSource === 'string' && parsed.DataSource.length > 0) {
        return parsed.DataSource;
      }
    } catch (error) {
    }
  }
  return undefined;
}

function normalize_source_ip(sourceIp) {
  return typeof sourceIp === 'string' && sourceIp.startsWith('::ffff:')
    ? sourceIp.slice(7)
    : sourceIp;
}

// Raw public keys as hex so they can be handed to worker threads.
function public_keys_by_actor_id(requestersLog) {
  const publicKeysById = {};
  requestersLog.forEach((requester) => {
    publicKeysById[requester.replier_name] = requester.replier_publicKey.toString('hex');
  });
  return publicKeysById;
}

function write_back_to_local_actor(localSocket, payload) {
  if (localSocket == undefined) {
    return;
  }
  const normalizedPayload = normalizeLocalPayload(payload);
  if (normalizedPayload == undefined) {
    return;
  }
  if (Buffer.isBuffer(normalizedPayload)) {
    localSocket.write(normalizedPayload);
    return;
  }
  localSocket.write(Buffer.from(normalizedPayload, 'utf8'));
}

module.exports = {
  create_end_flow_logger,
  unwrap_qkd_message,
  wrap_qkd_message,
  extract_transaction,
  parse_wire_message,
  extract_wire_data_source,
  normalize_source_ip,
  public_keys_by_actor_id,
  write_back_to_local_actor
};
