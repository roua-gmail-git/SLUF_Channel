'use strict';

function signaturesDisabled() {
    return (
        process.env.MACHINE_QUGRIDS_SKIP_SIGNATURES === '1' ||
        process.env.SLUF_SKIP_SIGNATURES === '1'
    );
}

function placeholderSignature() {
    return 'SIGNATURES_DISABLED';
}

module.exports = {
    placeholderSignature,
    signaturesDisabled
};
