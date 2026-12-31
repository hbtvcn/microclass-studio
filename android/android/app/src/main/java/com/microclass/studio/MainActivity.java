package com.microclass.studio;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;
import com.microclass.studio.composer.NativeComposer;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeComposer.class);
        super.onCreate(savedInstanceState);
    }
}
