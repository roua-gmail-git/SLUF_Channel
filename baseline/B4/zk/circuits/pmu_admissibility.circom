pragma circom 2.2.0;

template Num2Bits(n) {
    signal input in;
    signal output out[n];

    var sum = 0;
    for (var i = 0; i < n; i++) {
        out[i] <-- (in >> i) & 1;
        out[i] * (out[i] - 1) === 0;
        sum += out[i] * (1 << i);
    }

    sum === in;
}

template LessEqThan(n) {
    signal input a;
    signal input b;
    signal output out;

    component bits = Num2Bits(n + 1);
    bits.in <== (1 << n) + b - a;
    out <== bits.out[n];
}

template AssertLessEq(n) {
    signal input a;
    signal input b;

    component le = LessEqThan(n);
    le.a <== a;
    le.b <== b;
    le.out === 1;
}

template SignedAbs() {
    signal input value;
    signal input abs_value;
    signal input sign;

    sign * (sign - 1) === 0;
    value === abs_value * (1 - (2 * sign));
}

template PmuAdmissibility() {
    signal input V_k;
    signal input f_k;
    signal input rho_k;
    signal input V_prev;
    signal input f_prev;
    signal input V_min;
    signal input V_max;
    signal input f_min;
    signal input f_max;
    signal input rho_max;
    signal input DeltaV_max;
    signal input Deltaf_max;

    signal input rho_abs;
    signal input rho_sign;
    signal input deltaV_abs;
    signal input deltaV_sign;
    signal input deltaf_abs;
    signal input deltaf_sign;

    signal deltaV;
    signal deltaf;

    deltaV <== V_k - V_prev;
    deltaf <== f_k - f_prev;

    component vMinOk = AssertLessEq(32);
    vMinOk.a <== V_min;
    vMinOk.b <== V_k;

    component vMaxOk = AssertLessEq(32);
    vMaxOk.a <== V_k;
    vMaxOk.b <== V_max;

    component fMinOk = AssertLessEq(32);
    fMinOk.a <== f_min;
    fMinOk.b <== f_k;

    component fMaxOk = AssertLessEq(32);
    fMaxOk.a <== f_k;
    fMaxOk.b <== f_max;

    component rhoAbsOk = SignedAbs();
    rhoAbsOk.value <== rho_k;
    rhoAbsOk.abs_value <== rho_abs;
    rhoAbsOk.sign <== rho_sign;

    component rhoMaxOk = AssertLessEq(32);
    rhoMaxOk.a <== rho_abs;
    rhoMaxOk.b <== rho_max;

    component deltaVAbsOk = SignedAbs();
    deltaVAbsOk.value <== deltaV;
    deltaVAbsOk.abs_value <== deltaV_abs;
    deltaVAbsOk.sign <== deltaV_sign;

    component deltaVMaxOk = AssertLessEq(32);
    deltaVMaxOk.a <== deltaV_abs;
    deltaVMaxOk.b <== DeltaV_max;

    component deltafAbsOk = SignedAbs();
    deltafAbsOk.value <== deltaf;
    deltafAbsOk.abs_value <== deltaf_abs;
    deltafAbsOk.sign <== deltaf_sign;

    component deltafMaxOk = AssertLessEq(32);
    deltafMaxOk.a <== deltaf_abs;
    deltafMaxOk.b <== Deltaf_max;
}

component main {
    public [
        V_k,
        f_k,
        rho_k,
        V_prev,
        f_prev,
        V_min,
        V_max,
        f_min,
        f_max,
        rho_max,
        DeltaV_max,
        Deltaf_max
    ]
} = PmuAdmissibility();
